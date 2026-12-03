# Hot rows and counters

- **Situation:** view counts, likes, download counters, "number of orders today" updated on every request, per-tenant invoice or order numbering, a merchant account credited on every sale, `log_lock_waits` showing the same row, requests queueing behind one `UPDATE`.
- **Skip when:** the row is written a few times a minute. Stock for a flash sale and reservations: `backend/data/concurrency.md` (Advanced). Money balances: `backend/data/money.md`.
- **Decision:** a row written by many concurrent requests is never on the hot path's critical lock: counters that may lag are buffered (Redis, flushed every 10 s in one statement) or spread over 16 slot rows summed on read; numbers that must be gapless take their lock as the last statement of a short transaction; numbers that may have gaps come from a Postgres sequence.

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
- Order or reference numbers that may skip values use a `SEQUENCE` (`nextval` never blocks; a rollback leaves a gap). Gapless numbering only where the owner or the accountant requires it (legal invoices), and the format and rule come from them.
- Likes and other one-per-user counters: unique `(PostId, UserId)` row; the counter moves only when the insert or delete actually changed a row (`RETURNING`).
- Ids in counter endpoints are validated (uuid) → 400; an id of another tenant → 404.

### Standard — adds

- Buffered counter: `HINCRBY` in Redis per event, a job renames the hash and flushes it in one `UPDATE … FROM (VALUES …)` every 10 s. The loss window on a crash (≤ 10 s of views) is stated; money and stock are never buffered.
- Sharded counter when it must be in Postgres and exact: `CounterSlots(TenantId, Key, Slot)` with 16 slots; increment a random slot, read `SUM` over 16 rows.
- Gapless per-tenant numbering: `InvoiceCounters(TenantId, Year)` row, `UPDATE … SET "Next" = "Next" + 1 RETURNING`, last in the transaction; measured ceiling ≈ 1 / lock hold time.
- Lock waits observed: `log_lock_waits = on`, `pg_stat_activity.wait_event_type = 'Lock'` in the dashboard.

### Advanced — adds

- Credit-only hot accounts (a marketplace merchant credited per sale): append ledger entries without touching the balance row, roll the balance up in a job; debits still use the conditional update from `backend/data/money.md`.
- Per-key queues for one SKU in a flash sale (`backend/data/concurrency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 500 views/s on one product page | `HINCRBY` in Redis; the flush job writes once every 10 s: 0.1 row updates/s instead of 500 |
| 50 checkouts/s in one tenant with gapless invoice numbers | Counter row updated last; lock held ~2–5 ms → ceiling ~200/s; above it the owner chooses between a sequence with gaps and per-branch series |
| Order number with gaps allowed | `nextval('OrderNumberSeq')`; a rolled-back checkout leaves a gap, documented on the table |
| Same user likes twice in parallel | Unique `(PostId, UserId)`: one insert returns a row, the other returns none; the counter moves once |
| Script sends 1,000 view events/s for one post | Deduped per `(PostId, VisitorId)` with `SET NX EX 3600`; rate limit per IP; malformed id → 400; another tenant's post → 404 |
| Redis restarts between flushes | Up to 10 s of views lost, as stated; nothing else depends on the buffer |
| Flush job dies after `RENAME`, before the `UPDATE` | The `views:flushing:*` key stays; the next run flushes it first. A crash between `UPDATE` and `DEL` double-counts one 10 s batch: accepted for views, never used for money or stock |
| Two transactions update counters A, B and B, A | Keys sorted before updating; no deadlock |
| Data at 100×: sharded counter read on a dashboard | `SUM` over 16 rows by primary key, under 1 ms; 1,000 counters on a page read with one grouped query |
| Twice / parallel: two flush workers fire at the same time | The flush queue is created with pg-boss policy `singleton`, so one runs and the other waits; leftover `flushing` keys are only touched by that single run |
| Yearly gapless counter at midnight Africa/Cairo on 1 January | `Year` computed in the tenant's zone from the timezone database (DST-aware), not from UTC or a fixed offset |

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
        UPDATE "PostStats" AS S SET "Views" = S."Views" + V."N"
        FROM (VALUES ${Values}) AS V("TenantId", "PostId", "N")
        WHERE S."TenantId" = V."TenantId" AND S."PostId" = V."PostId"`)
    }
    await Redis.del(Key)
  }
}

export async function NextInvoiceNumber(Tx: TTx, TenantId: string, Year: number) {
  const [Row] = await Tx.update(InvoiceCounters)
    .set({ Next: sql`${InvoiceCounters.Next} + 1` })
    .where(and(eq(InvoiceCounters.TenantId, TenantId), eq(InvoiceCounters.Year, Year)))
    .returning({ Number: sql<number>`${InvoiceCounters.Next} - 1` })
  if (!Row) throw new AppError("INVOICE_COUNTER_MISSING", 500)
  return Row.Number
}
```

`FlushViews` runs every 10 s on a pg-boss queue created with `policy: "singleton"` (one active job at a time; `singletonKey` alone does nothing on a `standard` queue); the loop runs a fixed number of statements per leftover key, and the number of distinct posts per flush is bounded by traffic in 10 s (chunk the `VALUES` at 1,000 rows if it grows). `KEYS` is acceptable here because only a handful of `flushing` keys ever exist; use `SCAN` if the keyspace is large. `NextInvoiceNumber` is called as the last statement of the invoice transaction; its counter row is created with the tenant.

Other stacks: Laravel `Redis::hincrby` + scheduled flush; Prisma `$executeRaw` for the `VALUES` update; Rails `update_counters` is still a hot row, buffer it the same way.

## Verify

- [ ] `[M]` `grep -rn '"Views" + 1\|Count + 1' src/` finds no per-request increment on content rows.
- [ ] `[M]` 20 parallel likes by the same user leave exactly one row and a counter of 1.
- [ ] `[S]` k6: 500 views/s for 60 s on one post; `pg_stat_activity` shows no lock waits and the flushed total equals the deduped events sent.
- [ ] `[S]` 100 parallel invoices in one tenant produce numbers 1..100 with no gap and no duplicate; p95 lock wait recorded.
- [ ] `[A]` A credit-only account rolled up by the job equals the sum of its ledger entries.

## Pitfalls

- **Counter on the wide content row** → every view rewrites the whole row and its indexes, lock queue on popular posts → separate narrow table, batched.
- **Gapless numbering where gaps are allowed** → a global lock for nothing → sequence.
- **Hot-row update first in the transaction** → lock held during every later statement → update it last.

## Related

`backend/data/concurrency.md` · `backend/data/money.md` · `quality/performance/vacuum-bloat.md` · `backend/reliability/background-jobs.md` · `backend/data/time-zones.md`
