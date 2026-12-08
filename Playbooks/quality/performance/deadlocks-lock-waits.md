# Deadlocks and lock waits

- **Situation:** `deadlock detected` (`40P01`) in the logs, requests that hang for seconds then fail, `canceling statement due to lock timeout`, `log_lock_waits` lines, imports that deadlock each other, "it only fails under load", a payment allocation across several invoices that sometimes errors, finding who blocks whom.
- **Skip when:** the waits are all on one hot row (counters, numbering): `quality/performance/hot-rows-contention.md`. Choosing between atomic updates, constraints and row locks: `backend/data/concurrency.md`. Schema changes queueing behind queries: `backend/data/large-table-migrations.md`.
- **Decision:** deadlocks are prevented by order, not by luck: every transaction locks shared rows in one written order (tables in a fixed sequence, parents before children, rows by `Id` through a `SELECT … ORDER BY "Id" FOR NO KEY UPDATE` before any multi-row write, batch inputs sorted by their unique key); every wait is bounded (`lock_timeout` 5 s on the app role, 2 s in request paths); one transaction helper retries the whole transaction up to 3 times on `40P01`/`40001` with jitter; deadlocks and long waits are logged and counted. Timeouts, attempts and codes are defaults when the project has its own; no network call inside a retried transaction is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any transaction that writes more than one shared row: fixed order, `lock_timeout`, no network inside |
| Standard | Production: written table order, retrying helper, `log_lock_waits`, deadlock counter alert, blocking-chain query in the runbook |
| Advanced | High write concurrency: lock-order review in PRs, concurrency tests per multi-row write, triggers audited for hidden locks |

## Rules

### Minimum — always, never cut

- A multi-row `UPDATE … WHERE "Id" IN (…)` locks rows in the order the plan visits them, not sorted. When two transactions can touch overlapping sets, lock first with `SELECT "Id" … ORDER BY "Id" FOR NO KEY UPDATE`, then write.
- Use `FOR NO KEY UPDATE` when the key does not change: `FOR UPDATE` also blocks inserts of child rows, because each foreign-key check takes `FOR KEY SHARE` on the parent.
- Batch inserts and upserts into a table with a unique index are sorted by the conflict key first: two importers inserting the same keys in different orders wait on each other's uncommitted keys and deadlock.
- Transactions hold no network call, sleep or user wait (`quality/performance/connection-pooling.md`); a retry must be able to run the body again safely.
- Waits are bounded: the app role has `lock_timeout = '5s'` (`devops/postgres-ops.md`); request paths set `SET LOCAL lock_timeout = '2s'`; `55P03` becomes `409 OPERATION_IN_PROGRESS` (the default of `backend/data/advisory-locks.md`).
- Every locking query carries the tenant filter, so a request can never lock another tenant's rows.

### Standard — adds

- A written lock order for the schema (for example `Customers → Payments → Invoices → InvoiceLines → StockLevels`), with rows of one table by `Id`; advisory locks before row locks (`backend/data/advisory-locks.md`). Code review checks new transactions against it.
- One helper (`InTxRetry`) runs transactions that can meet `40P01` or `40001`: whole-transaction retry, at most 3 attempts, backoff 50–200 ms with jitter, then `503 OVERLOADED` with `Retry-After: 1`. Never retry a single statement inside a broken transaction.
- `log_lock_waits = on` with `deadlock_timeout = 1s` (default): every wait over 1 s and every deadlock is written to the server log with both statements.
- Alert when `pg_stat_database.deadlocks` grows by more than 5 in an hour; the runbook query lists blocking chains with `pg_blocking_pids`.

### Advanced — adds

- Each multi-row write path has a concurrency test with overlapping sets in opposite orders (`quality/testability/concurrency-tests.md`).
- Triggers that write other tables (counters, audit, summaries) are listed in the lock order, since they take locks the calling code does not show.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two payment allocations over invoices `{A, B}` and `{B, A}` at once | Both lock `A` then `B` by `ORDER BY "Id"`; the second waits a few milliseconds; no deadlock |
| Two imports upsert overlapping SKUs in file order | Inputs sorted by `(TenantId, Sku)` before each chunk, so they insert in the same order; one waits, none deadlocks |
| Order row locked with `FOR UPDATE` while another request adds a line to it | The line insert's FK check waits on the parent; with `FOR NO KEY UPDATE` it does not |
| Deadlock still happens (a path missed the order) | One transaction gets `40P01` after about 1 s; `InTxRetry` reruns it; the log shows both statements and the path is fixed |
| Third deadlock in a row on the same request | `503 OVERLOADED` with `Retry-After: 1`; nothing half-written, since each attempt rolled back whole |
| A nightly job holds row locks for minutes | Requests wait 2 s, get `409 OPERATION_IN_PROGRESS`; the job is changed to commit per chunk (`backend/reliability/long-jobs-progress-resume.md`) |
| A retried transaction had called the SMS provider | Not possible by rule: the SMS is an `Outbox` row in the transaction, sent after commit (`architecture/events-side-effects.md`) |
| Attacker: 5,000 invoice ids, or another tenant's invoice id, in one allocation | `400 VALIDATION_FAILED` above 100 ids; the other tenant's id is not matched by the tenant-filtered lock, so `404 INVOICE_NOT_FOUND` and nothing of theirs is locked |
| Data at 100×: 300 allocations/s over 20,000 open invoices | Each transaction locks a few rows in `Id` order and commits in under 50 ms; `log_lock_waits` stays quiet; waits appear only on truly shared invoices |
| Twice / parallel: the same payment allocated by two requests | The payment row is locked first, so the second waits, then sees the first's allocations and is rejected by the remaining-amount rule (`409`) |

## Example — Standard, Bun + Drizzle

```ts
export async function InTxRetry<T>(Body: (Tx: TTx) => Promise<T>, Attempt = 1): Promise<T> {
  try {
    return await db.transaction(Body)
  } catch (Err) {
    const Code = PgCode(Err)
    if (Code === "55P03") throw new AppError("OPERATION_IN_PROGRESS", 409)
    if (Code !== "40P01" && Code !== "40001") throw Err
    if (Attempt >= 3) throw new AppError("OVERLOADED", 503, { RetryAfter: 1 })
    await Bun.sleep(50 * Attempt + Math.random() * 100)
    return InTxRetry(Body, Attempt + 1)
  }
}

export const AllocatePayment = (TenantId: string, PaymentId: string, Lines: { InvoiceId: string; AmountMinor: bigint }[]) =>
  InTxRetry(async (Tx) => {
    await Tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
    const [Payment] = await Tx.select({ Id: Payments.Id }).from(Payments)
      .where(and(eq(Payments.TenantId, TenantId), eq(Payments.Id, PaymentId))).for("no key update")
    if (!Payment) throw new AppError("PAYMENT_NOT_FOUND", 404)
    const Ids = [...new Set(Lines.map((L) => L.InvoiceId))]
    const Locked = await Tx.select({ Id: Invoices.Id }).from(Invoices)
      .where(and(eq(Invoices.TenantId, TenantId), inArray(Invoices.Id, Ids)))
      .orderBy(Invoices.Id).for("no key update")
    if (Locked.length !== Ids.length) throw new AppError("INVOICE_NOT_FOUND", 404)
    await ApplyAllocations(Tx, TenantId, PaymentId, Lines)
  })
```

```sql
SELECT pid, pg_blocking_pids(pid) AS "BlockedBy", wait_event_type, wait_event,
       now() - xact_start AS "TxAge", left(query, 120) AS "Query"
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0
ORDER BY xact_start;
```

`Lines` is validated at the edge (1–100 items, amounts as positive minor units). `ApplyAllocations` re-reads the locked invoices' open amounts and applies the remaining-amount rule with conditional updates (`backend/data/money.md`); its writes touch only rows already locked, in the same order. `PgCode` is the shared helper of `backend/data/advisory-locks.md` (`cause.errno ?? cause.code ?? code`: Drizzle 0.44+ wraps driver errors, Bun SQL puts the SQLSTATE on `errno`). Ran on PostgreSQL 16 + Drizzle 0.45 with 20 parallel two-row transactions in opposite orders: without the ordered lock, 23 retries and 12 failures (`409`/`503`); with it, 0 retries; a parent held `FOR UPDATE` blocked a child insert's foreign-key check, `FOR NO KEY UPDATE` did not. The blocking query is for operators; its `query` column can hold literals, so its output stays out of shared channels.

Other stacks: Laravel `lockForUpdate()` after `orderBy('id')`, retries with `DB::transaction($fn, 3)`; Prisma interactive transactions with `$queryRaw` for `FOR NO KEY UPDATE` and a retry wrapper on `P2034`.

## Verify

- [ ] `[M]` Every multi-row write on shared rows is preceded by an ordered locking `SELECT` or touches rows in a sorted, deterministic order.
- [ ] `[M]` `SHOW lock_timeout` as the app role returns `5s`.
- [ ] `[S]` Concurrency test: 50 pairs of allocations over the same invoices in opposite orders → 0 deadlocks, totals correct.
- [ ] `[S]` Test: a transaction body forced to raise `40P01` twice succeeds on the third attempt; three times returns 503.
- [ ] `[A]` `pg_stat_database.deadlocks` did not grow during the load test.

## Pitfalls

- **`UPDATE … WHERE "Id" IN (…)` from two requests with overlapping ids** → deadlocks under load → ordered `FOR NO KEY UPDATE` first.
- **`FOR UPDATE` on a parent** → child inserts queue behind it → `FOR NO KEY UPDATE`.
- **Retrying the failed statement instead of the transaction** → `current transaction is aborted` → retry the whole body.
- **Raising `deadlock_timeout` to make errors rarer** → longer stalls, same deadlocks → fix the order.

## Related

`backend/data/concurrency.md` · `backend/data/advisory-locks.md` · `quality/performance/hot-rows-contention.md` · `quality/testability/concurrency-tests.md` · `backend/data/large-table-migrations.md` · `devops/postgres-ops.md` · `quality/performance/long-transactions.md`
