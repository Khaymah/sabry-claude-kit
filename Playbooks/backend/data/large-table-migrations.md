# Migrations on large tables

- **Situation:** a schema change on a table with millions of rows or several GB: "the migration locked the site", `int` id about to overflow, change a column type, add a foreign key, primary key or `NOT NULL` to a big table, partition an existing table, a backfill that makes the replica lag.
- **Skip when:** the table is small (under ~1M rows and ~1 GB) or the change is the normal expand/contract flow: `backend/data/migrations.md` covers that, with timeouts, batched backfills and `CONCURRENTLY`. This file adds which statements rewrite or scan, how to replace each, and the hard cases.
- **Decision:** before a migration touches a large table, classify every statement by the lock it takes and whether it rewrites or scans the table; any statement that rewrites or scans while holding `ACCESS EXCLUSIVE` is replaced by its online form (new column plus batched backfill, `CONCURRENTLY`, `NOT VALID` then `VALIDATE`, `ADD CONSTRAINT … USING INDEX`), and each step runs with `lock_timeout` and a retry. Thresholds and batch sizes are defaults when the project has its own; never locking a hot table for longer than the lock timeout is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any table over ~1M rows: the statement classification and online forms below |
| Standard | Paying clients: rehearsal on a production-sized copy, throttled backfill, disk and replica checks |
| Advanced | Zero-downtime SLA or hundreds of millions of rows: key-type swaps, partitioning, `pg_repack` |

## Rules

### Minimum — always, never cut

- Know the size first: `SELECT pg_size_pretty(pg_total_relation_size('"Orders"'))` and `reltuples` from `pg_class`. Over the threshold, this file applies.
- Statements that rewrite the whole table under `ACCESS EXCLUSIVE` (never on a large live table): `ALTER COLUMN … TYPE` unless binary-compatible (`varchar(n)` → `text` and raising a `varchar` limit are free; `int` → `bigint` is a rewrite), `ADD COLUMN` with a volatile default (`gen_random_uuid()`, `clock_timestamp()`), adding a `STORED` generated column, `SET EXPRESSION` (PG17+), `VACUUM FULL`, `CLUSTER`.
- Free since PG11: `ADD COLUMN` nullable, or with a constant default (`DEFAULT false`, `DEFAULT 0`); `DROP COLUMN` (metadata only, space reclaimed later).
- Statements that scan under a strong lock, replaced by their online form:
  - `ADD CHECK` / `SET NOT NULL` → `ADD CONSTRAINT … CHECK (…) NOT VALID`, then `VALIDATE CONSTRAINT` (takes `SHARE UPDATE EXCLUSIVE`, reads and writes continue); `SET NOT NULL` then skips its scan (PG12+) because a validated check proves it.
  - `ADD FOREIGN KEY` → `NOT VALID`, then `VALIDATE` in a later migration.
  - `ADD PRIMARY KEY` / `ADD UNIQUE` → `CREATE UNIQUE INDEX CONCURRENTLY`, then `ADD CONSTRAINT … PRIMARY KEY USING INDEX`.
  - `CREATE INDEX` → `CONCURRENTLY`; `REINDEX` → `REINDEX INDEX CONCURRENTLY` (PG12+).
- Even an instant `ALTER` waits for `ACCESS EXCLUSIVE` behind any running query and blocks every query queued after it: `SET lock_timeout = '3s'` and retry up to 5 times with a pause, off-peak.
- A failed `CREATE INDEX CONCURRENTLY` leaves an `INVALID` index that still slows writes: check `pg_index.indisvalid`, `DROP INDEX CONCURRENTLY IF EXISTS`, then retry.
- Backfills walk the primary key in batches, never `OFFSET` and never one `UPDATE` over the table (`backend/data/migrations.md` example).

### Standard — adds

- Rehearse on a restored production-sized copy (`devops/staging-environment.md`) and write the measured duration of each step in the PR.
- Free disk before any rewrite or new index: at least the table's (or index's) size plus 20%; `disk-full` mid-migration is an outage (`devops/disk-full-runbook.md`).
- Throttle backfills: 1,000–5,000 rows per transaction, a pause between batches, and stop while replica replay lag exceeds 30 s (`backend/reporting/read-replicas-warehouse.md`).
- After a backfill over more than ~10% of the rows: `VACUUM (ANALYZE)` the table, so dead tuples and stale statistics do not slow the next day (`quality/performance/vacuum-bloat.md`).
- Alert on 32-bit sequences above 50% of 2,147,483,647 (`SELECT last_value FROM "Orders_Id_seq"`), so the `bigint` swap is planned, not an emergency.

### Advanced — adds

- `int` → `bigint` key swap: add `IdNew bigint`, a trigger copying `Id` into it on insert and update, batched backfill, `CREATE UNIQUE INDEX CONCURRENTLY` on it, then one short transaction: drop the old constraint, `ADD CONSTRAINT … PRIMARY KEY USING INDEX`, rename columns, move the sequence ownership. Every referencing foreign-key column gets the same treatment first.
- Partitioning a live table: create the partitioned table, dual-write, backfill old rows by range, switch reads, then swap names; or attach the old table as one partition after adding a validated `CHECK` that matches its bounds, which avoids the attach scan.
- `pg_repack` for bloat or column reordering without a long lock, run by a job under an advisory lock (`backend/data/advisory-locks.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `ALTER TABLE "Orders" ADD COLUMN "IsGift" boolean NOT NULL DEFAULT false` on 80M rows | Instant (constant default, PG11+); old rows read `false`; confirm `false` is right for old rows before shipping |
| `ADD COLUMN "PublicId" uuid DEFAULT gen_random_uuid()` on 80M rows | Refused in review: volatile default rewrites the table; add it nullable, set the default for new rows, backfill in batches, then `NOT NULL` via validated check |
| `timestamp` → `timestamptz` on a big table | Rewrite-free only when the session `TimeZone` is `UTC` (PG12+); values are read as UTC, so check they were stored as UTC, never Cairo local time |
| A 6-hour analytics query holds a lock on `Orders` when the migration starts | The `ALTER` waits 3 s, fails on `lock_timeout`, the site keeps serving; retried later or the query is cancelled by the owner's decision |
| `VALIDATE CONSTRAINT` finds 12 old rows that break the new check | Fails without blocking writes; those rows are reported and fixed in a data migration, then validate again; the `NOT VALID` check already rejects new bad writes |
| An old row that violates a `NOT VALID` check is updated on another column | The update fails with `23514`: `NOT VALID` skips only the existing-rows scan, so fix the old rows before code touches them |
| `CREATE INDEX CONCURRENTLY` killed by a deploy restart | `INVALID` index left; the next migration drops it concurrently and recreates it; `IF NOT EXISTS` alone would keep the broken one |
| Data at 100×: 500M rows, backfill of one column | Keyset batches of 5,000 by `Id` (~100k statements), each under 200 ms, throttled on replica lag, resumable from the last `Id`; WAL volume budgeted with the backup owner |
| Integer `Id` at 1.9 billion | Alert fired at 50%; the bigint swap runs over a week of batches; at the limit inserts fail with `nextval: reached maximum value`, which is the outage this avoids |
| Backfill computes a tenant-scoped value (per-tenant number) | Each batch joins on `TenantId` as well as the id; a batch never mixes values across tenants; RLS bypass is limited to the migration role |
| Twice / parallel: the deploy retries while the first migration still runs | The migration runner holds `pg_try_advisory_lock` (`devops/migrations-in-deploy.md`); the second run waits or exits; every step is idempotent (`IF NOT EXISTS`, `WHERE "IdNew" IS NULL`) |

## Example — Standard, add a foreign key and `NOT NULL` online

```sql
SET lock_timeout = '3s';
ALTER TABLE "Orders" ADD CONSTRAINT "OrdersCustomerFk"
  FOREIGN KEY ("TenantId", "CustomerId") REFERENCES "Customers" ("TenantId", "Id") NOT VALID;
ALTER TABLE "Orders" ADD CONSTRAINT "OrdersCustomerNotNull" CHECK ("CustomerId" IS NOT NULL) NOT VALID;
```

```sql
SET statement_timeout = 0;
ALTER TABLE "Orders" VALIDATE CONSTRAINT "OrdersCustomerFk";
ALTER TABLE "Orders" VALIDATE CONSTRAINT "OrdersCustomerNotNull";
SET lock_timeout = '3s';
ALTER TABLE "Orders" ALTER COLUMN "CustomerId" SET NOT NULL;
ALTER TABLE "Orders" DROP CONSTRAINT "OrdersCustomerNotNull";
```

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function RunWithLockRetry(Statement: SQL, Attempts = 5) {
  for (let I = 1; I <= Attempts; I++) {
    try {
      return await db.transaction(async (Tx) => {
        await Tx.execute(sql`SET LOCAL lock_timeout = '3s'`)
        return Tx.execute(Statement)
      })
    } catch (Err) {
      if (PgCode(Err) !== "55P03" || I === Attempts) throw Err
      await Bun.sleep(10_000 * I)
    }
  }
}
```

The second file runs as a later migration, after the first deployed; `VALIDATE` scans with a weak lock, so the open `statement_timeout` is safe there and only there. `PgCode` reads `cause.errno`, then `cause.code`, then `code`, because Drizzle 0.44+ wraps driver errors (Bun SQL puts the SQLSTATE in `errno`); `55P03` is `lock_not_available`. `db` here is the migrator's own `max: 1` connection; `CONCURRENTLY` statements cannot run inside a transaction and `drizzle-kit migrate` runs all pending files in one, so they go in the separate post-migrate script, one per file, with the `indisvalid` check (`devops/migrations-in-deploy.md`). The composite FK needs a unique key on `Customers (TenantId, Id)`.

Other stacks: Laravel and Rails migrations need the same raw SQL for `NOT VALID` and `CONCURRENTLY` (Rails: `disable_ddl_transaction!`); `strong_migrations` / `squawk` flag the rewriting forms.

## Verify

- [ ] `[M]` Every migration touching a large table lists, per statement, its lock and "rewrite / scan / instant" in the PR.
- [ ] `[M]` No `ADD COLUMN … DEFAULT <volatile>`, no plain `ADD FOREIGN KEY` or `ADD CHECK` without `NOT VALID`, no index without `CONCURRENTLY` on a large table.
- [ ] `[M]` `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid` returns nothing after deploy.
- [ ] `[S]` Rehearsal timings on a production-sized copy are in the PR; free disk checked.
- [ ] `[S]` A 32-bit sequence alert exists at 50%.
- [ ] `[A]` The key swap was rehearsed end to end, including referencing tables.

## Pitfalls

- **Trusting "it ran in 2 s on staging"** → staging had 10k rows → rehearse on production-sized data.
- **No `lock_timeout` on an instant `ALTER`** → it queues behind a long query and every request queues behind it → 3 s timeout and retry.
- **`NOT VALID` treated as "old rows are fine forever"** → updates to those rows start failing → fix them, then validate.

## Related

`backend/data/migrations.md` · `devops/deploy-zero-downtime.md` · `quality/performance/vacuum-bloat.md` · `backend/data/check-constraints-validation.md` · `Stacks/Database.md` §6
