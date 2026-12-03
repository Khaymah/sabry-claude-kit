# Long transactions

- **Situation:** `idle in transaction` sessions in `pg_stat_activity`, a transaction open for 40 minutes, a payment provider called inside `db.transaction`, tables bloating although autovacuum runs, a migration stuck behind "something", pool connections all busy while the database is idle, an export holding a snapshot for an hour, `terminating connection due to idle-in-transaction timeout`.
- **Skip when:** fixing the bloat a long transaction already caused (`quality/performance/vacuum-bloat.md`), or lock-order deadlocks between short transactions (`quality/performance/deadlocks-lock-waits.md`). Pool sizing: `quality/performance/connection-pooling.md`.
- **Decision:** a transaction lives only as long as its SQL: request transactions finish in under a second, job chunks in under 10 seconds, and nothing waits on the network, a file or a person while one is open; the database enforces it per role (`idle_in_transaction_session_timeout` 60 s, and on PostgreSQL 17+ `transaction_timeout` 60 s for the app role and 15 min for the jobs role); long reads are keyset batches of short statements, and the one allowed long snapshot is a read-only export job; the oldest open transaction is a monitored number with an alert at 5 minutes. Limits are defaults when the project has its own; no network call inside a transaction is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app: no network or file work inside transactions, idle-in-transaction timeout on the app role |
| Standard | Production: per-role transaction timeouts, oldest-transaction alert, exports in short batches, runbook query |
| Advanced | Replicas, logical slots or CDC: slot and replica feedback monitoring, export snapshots on `ReportDb`, a separate jobs role budget |

## Rules

### Minimum — always, never cut

- Inside a `db.transaction` callback: SQL only. No `fetch`, provider SDK, email, file upload, `Bun.sleep`, waiting for a queue, or a loop over a user-sized list of awaited non-SQL work. External effects go through the `Outbox` in the transaction and run after commit (`architecture/events-side-effects.md`).
- A flow that needs a provider answer in the response (checkout redirect) commits its rows first, calls the provider outside any transaction, then records the result in a second short transaction guarded by status.
- The app role has `idle_in_transaction_session_timeout = '60s'` (`devops/postgres-ops.md`): a forgotten `BEGIN` from a crashed handler or a console session is ended by the database.
- Reads of large sets are keyset batches (`"Id" > $Cursor ORDER BY "Id" LIMIT 1000`), each its own statement outside a long transaction; the set is bounded at the start (`To` ≤ the start time, or `Id` ≤ max at start).

### Standard — adds

- PostgreSQL 17+: `transaction_timeout` per role (`app` 60 s, `jobs` 15 min, migrations their own role). It ends the session, so the pool must discard the connection and the job must be retry-safe.
- An export that needs one consistent snapshot (`backend/reporting/large-exports.md`) is the allowed exception: `REPEATABLE READ READ ONLY`, run as a job under the jobs role, finished within its 15 min budget or split by period.
- Alert when the oldest `xact_start` among client backends passes 5 minutes, and when `age(backend_xmin)` of any backend passes 100 million transactions; the alert names `application_name`, so set it per process (`api`, `worker`, `export`).
- Job chunks commit separately (`backend/reliability/long-jobs-progress-resume.md`); a chunk that takes over 10 s gets a smaller batch size.

### Advanced — adds

- Replication slots are monitored: an inactive slot holds WAL and, for logical slots, `catalog_xmin`; alert when one is inactive for 10 minutes (`backend/reporting/change-data-capture.md`).
- With `hot_standby_feedback = on` (`backend/reporting/read-replicas-warehouse.md`), a long replica query holds back vacuum on the primary too: the replica's report role has its own `statement_timeout`.
- `max_prepared_transactions = 0` unless two-phase commit is used; `pg_prepared_xacts` is empty in the weekly check.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Checkout calls the payment provider inside the order transaction and the provider hangs for 30 s | Not allowed: the order commits as `PendingPayment`, the call runs after commit with its own timeout (`backend/reliability/outbound-calls.md`), then a second transaction sets the intent id `WHERE "Status" = 'PendingPayment'` |
| A developer leaves `BEGIN` open in `psql` on production | The session is terminated after 60 s idle in transaction; locks and snapshot released |
| A handler throws between two queries without rolling back (manual `BEGIN` on a reserved connection) | The helper always runs `db.transaction`, which rolls back on throw; manual `BEGIN` is banned by review |
| 2M-row CSV export from the primary, 10 minutes | Keyset batches of 1,000, each a short statement; no snapshot held; rows created after the start are excluded by `To` ≤ start time |
| Stock valuation export that legally needs one point in time | One read-only `REPEATABLE READ` job on `ReportDb` within 15 min; `SnapshotAt` printed in the file |
| Logical replication slot of a removed CDC consumer | Inactive-slot alert after 10 minutes; the slot is dropped after confirming the consumer is gone; `pg_wal` stops growing |
| `transaction_timeout` ends a job's session mid-chunk | The chunk rolls back whole; the job retries from its committed cursor; the pool opens a new connection |
| Attacker: a client reads a download very slowly to hold server resources | The endpoint reads in batches between writes and holds no transaction or connection while the client reads (`quality/performance/streaming-responses.md`); the pool cannot be drained this way |
| Data at 100×: 500 requests/s of 20 ms transactions plus one stuck 10-minute transaction | The stuck one holds the vacuum horizon for every table; churn tables (`Sessions`, `Outbox`) bloat; the 5-minute alert fires and the 60 s timeout would have ended it |
| Twice / parallel: two long jobs run over the same table | Each commits per chunk, so neither holds a snapshot longer than one chunk; their row locks follow `quality/performance/deadlocks-lock-waits.md` |

## Example — Standard, Bun + Drizzle

```sql
ALTER ROLE app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE app SET transaction_timeout = '60s';
ALTER ROLE jobs SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE jobs SET transaction_timeout = '15min';

SELECT pid, usename, application_name, state, now() - xact_start AS "TxAge", age(backend_xmin) AS "XminAge", left(query, 120) AS "Query"
FROM pg_stat_activity
WHERE backend_type = 'client backend' AND xact_start < now() - interval '1 minute'
ORDER BY xact_start;

SELECT slot_name, slot_type, active, age(xmin) AS "XminAge", age(catalog_xmin) AS "CatalogXminAge" FROM pg_replication_slots;
```

```ts
export async function StartCheckout(TenantId: string, CustomerId: string, Cart: TCart) {
  const Order = await db.transaction((Tx) => CreatePendingOrder(Tx, TenantId, CustomerId, Cart))
  const Intent = await Paymob.CreateIntent({ AmountMinor: Order.TotalMinor, Currency: Order.Currency, IdempotencyKey: `order:${Order.Id}` })
  const [Updated] = await db.update(Orders).set({ PaymentIntentId: Intent.Id })
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, Order.Id), eq(Orders.Status, "PendingPayment"), isNull(Orders.PaymentIntentId)))
    .returning({ Id: Orders.Id })
  if (!Updated) throw new AppError("ORDER_STATE_CHANGED", 409)
  return { OrderId: Order.Id, RedirectUrl: Intent.RedirectUrl }
}

export async function* OrderBatches(TenantId: string, From: Date, To: Date) {
  let Cursor: { CreatedAt: Date; Id: string } | null = null
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- one short keyset statement per batch
    const Rows = await db.select(ExportColumns).from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), gte(Orders.CreatedAt, From), lt(Orders.CreatedAt, To),
        Cursor ? sql`(${Orders.CreatedAt}, ${Orders.Id}) > (${Cursor.CreatedAt.toISOString()}::timestamptz, ${Cursor.Id}::uuid)` : undefined))
      .orderBy(Orders.CreatedAt, Orders.Id)
      .limit(1_000)
    if (Rows.length === 0) return
    yield Rows
    Cursor = { CreatedAt: Rows[Rows.length - 1].CreatedAt, Id: Rows[Rows.length - 1].Id }
  }
}
```

`transaction_timeout` exists from PostgreSQL 17 and terminates the session (PostgreSQL 17 docs); when it is not longer than `idle_in_transaction_session_timeout` the idle timeout is ignored. On older versions keep the idle timeout, a `statement_timeout` per role and the alert. A JS `Date` bound inside a raw `sql` template throws in the postgres driver, hence `toISOString()` with `::timestamptz`; `CreatedAt` is `timestamptz(3)` as in `backend/api/pagination.md`, because a `Date` keeps only milliseconds and a microsecond column makes the keyset re-read the same rows (ran on PostgreSQL 16 + Drizzle 0.45: the loop never advanced). The checkout's provider call carries its own timeout and idempotency key (`backend/reliability/idempotency.md`); a crash between the call and the update is repaired by the provider webhook, which finds the order by id. `To` is capped at the request time and `ExportColumns` lists only exported columns. An index `("TenantId", "CreatedAt", "Id")` serves each batch.

Other stacks: Laravel `DB::afterCommit()` for the provider call; Prisma interactive transactions take a `timeout` option (default 5 s), keep it, never raise it to fit a network call.

## Verify

- [ ] `[M]` `grep` finds no `fetch`, provider client, mailer or storage call inside any `transaction(` callback.
- [ ] `[M]` As the app role, `SHOW idle_in_transaction_session_timeout` returns `1min`.
- [ ] `[S]` Test: a transaction left idle for 61 s is terminated and the next request on the pool succeeds.
- [ ] `[S]` The oldest-transaction alert fires in staging when a `BEGIN` is held for 5 minutes.
- [ ] `[A]` `pg_replication_slots` has no inactive slot and `pg_prepared_xacts` is empty.

## Pitfalls

- **Provider call inside `db.transaction`** → row locks and a pool connection held for the provider's latency, vacuum blocked → commit, call, record.
- **One transaction around a whole import or export** → a snapshot held for minutes, bloat everywhere → keyset batches, chunk commits.
- **Raising the timeout because a job hit it** → the long transaction stays → smaller chunks.
- **Monitoring only slow statements** → an idle-in-transaction session runs no statement and never shows → alert on `xact_start` age.

## Related

`quality/performance/vacuum-bloat.md` · `quality/performance/connection-pooling.md` · `architecture/events-side-effects.md` · `backend/reliability/long-jobs-progress-resume.md` · `backend/reporting/large-exports.md` · `devops/postgres-ops.md` · `quality/performance/deadlocks-lock-waits.md`
