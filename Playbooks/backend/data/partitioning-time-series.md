# Partitioning time-series tables

- **Situation:** an events, logs, readings, stock movements, messages or usage table growing by millions of rows a month; "deleting old rows takes hours", "the table is 200 GB", "should we partition", monthly partitions, dropping old data fast, a partitioned table rejecting inserts.
- **Skip when:** the table stays under ~50M rows or its old rows are never removed in bulk: a B-tree on `(TenantId, CreatedAt)` and BRIN do the job (`quality/performance/full-table-scans.md`). Rows other tables reference by foreign key (orders, invoices, customers) are not partitioned by time.
- **Decision:** append-mostly tables that pass ~50M rows, or whose retention is "drop everything older than N months", are declaratively partitioned by `RANGE` on their own event time, one partition per month, created three months ahead by a scheduled job, with no `DEFAULT` partition; retention drops whole partitions with `DETACH … CONCURRENTLY` then `DROP`, never `DELETE`. Interval, horizon and names are defaults when the project has none; tenant filter, edge validation of the event time and parameterised SQL are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Not partitioned yet: `(TenantId, CreatedAt)` index, batched purge (`backend/data/data-retention.md`) |
| Standard | Over ~50M rows or a retention rule by age: monthly partitions, ahead-of-time job, drop by partition |
| Advanced | Converting a live unpartitioned table, hundreds of GB, per-partition storage moves or archive exports |

## Rules

### Minimum — always, never cut

- The partition key is the row's own immutable time column (`OccurredAt` or `CreatedAt`, `timestamptz`), never a column that is updated later or a tenant id.
- Every primary key and unique index includes the partition column (`PRIMARY KEY ("Id", "OccurredAt")`); Postgres refuses otherwise. A dedupe key that must hold across months is enforced elsewhere (a small non-partitioned `ProcessedKeys` table), not by hoping.
- Nothing references a partitioned table by foreign key; it references others (`TenantId`, `ProductId`) normally.
- Every query on it filters on the partition column with a bounded range (at most 366 days, `backend/data/time-zones.md`) plus `TenantId`, so the planner prunes to the touched months. A query without a time range is a review failure.
- A client-supplied event time is validated at the edge: not older than the oldest open partition and not more than 5 minutes in the future → else `400 VALIDATION_FAILED` with `Details` naming the field. No row ever reaches "no partition found".
- Partition DDL takes identifiers and bounds, which cannot be bind parameters: build them only from dates the job computes, checked against `^\d{4}_\d{2}$`, never from input.

### Standard — adds

- Partitions are created by a daily job (`backend/workflows/scheduled-jobs.md`) that ensures the current month plus the next three exist, under `SET lock_timeout = '5s'` and an advisory lock; a failure alerts, with three months of slack before inserts would fail.
- No `DEFAULT` partition: rows landing there block the creation of the matching month later, and `DETACH PARTITION CONCURRENTLY` is not allowed while one exists. An alert fires when fewer than two future partitions exist.
- Month bounds are UTC midnights; a report for a Cairo month touches two partitions at the edges, which pruning still handles.
- Size the interval so one partition holds roughly 1–50 GB; keep the total under ~500 partitions (planning time grows with the count). Daily partitions only when one month passes ~50 GB.
- Retention reads its months from `SystemSettings`; the job detaches with `ALTER TABLE … DETACH PARTITION … CONCURRENTLY` (outside a transaction), archives if the policy says so (`backend/data/archiving-cold-data.md`), then `DROP TABLE`.
- Indexes are declared on the parent so new partitions inherit them; a new index on an existing partitioned table is `CREATE INDEX … ON ONLY` the parent, then `CREATE INDEX CONCURRENTLY` on each partition, then `ALTER INDEX … ATTACH PARTITION` for each, all in the post-migrate script (`backend/data/migrations.md`), never a migration file.
- Drizzle Kit does not generate `PARTITION BY`: the table is a hand-written SQL migration (`drizzle-kit generate --custom`), and the Drizzle table definition is kept only for typed queries.

### Advanced — adds

- Converting a live table: create the new partitioned parent, add one `CHECK` matching the old table's whole time range (the bounds it will be attached with) `NOT VALID`, `VALIDATE` it, attach the old table as one historical partition (the valid check skips the scan), rename in one short transaction, and let new months start in new partitions.
- BRIN on the time column inside very large partitions; old partitions moved to a cheaper tablespace or exported and dropped.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Mobile client sends `OccurredAt: 2031-01-01` or `1999-01-01` | `400 VALIDATION_FAILED`, `Details: [{ Field: "OccurredAt", Code: "out_of_range" }]`; no insert attempted |
| Partition job did not run for two months | Inserts still succeed (three months created ahead); the "fewer than two future partitions" alert has already fired |
| Report "last 30 days" at 00:30 Cairo on the 1st | Range computed with `DayBounds` in the tenant zone; the plan touches two partitions, never all |
| Query without `OccurredAt` (lookup by `Id` alone) | Scans every partition's index; endpoints take `Id` plus the time from the cursor or URL, or the lookup goes to a small non-partitioned table |
| Retention drops month 2025-11 while a report reads it | `DETACH … CONCURRENTLY` waits for running queries; new queries no longer see it; then `DROP` |
| Attacker: tenant B asks for events with tenant A's `EntityId` | Query carries `TenantId` from the session: empty result, `404` for the entity; partitioning never replaces the tenant filter |
| Unique `EventKey` per tenant must hold across months | Enforced by `ProcessedKeys ("TenantId", "EventKey")` written in the same transaction; the partitioned table's unique index only covers one month |
| Adding an index to a 400 GB partitioned table | `ON ONLY` parent, `CONCURRENTLY` per partition, attach each; writes never blocked |
| Data at 100×: 5B rows, 3,000 inserts/s | Monthly partitions of ~150M rows; inserts touch only the current partition's indexes; a 7-day tenant query prunes to one or two partitions and uses `(TenantId, OccurredAt)` |
| Drop job killed during `DETACH … CONCURRENTLY`, or started twice | The partition is left "detach pending"; the next run (one at a time, as a singleton scheduled job) sees `inhdetachpending`, runs `DETACH … FINALIZE`, then `DROP`; never a daily failure loop |
| Twice / parallel: two app servers run the partition job at the same minute | `pg_try_advisory_xact_lock` lets one run; `CREATE TABLE IF NOT EXISTS … PARTITION OF` makes a repeat a no-op |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE TABLE "Events" (
  "Id" uuid NOT NULL,
  "TenantId" uuid NOT NULL,
  "Type" text NOT NULL CHECK (length("Type") <= 64),
  "Payload" jsonb NOT NULL,
  "OccurredAt" timestamptz NOT NULL,
  PRIMARY KEY ("Id", "OccurredAt")
) PARTITION BY RANGE ("OccurredAt");
CREATE INDEX "EventsTenantTime" ON "Events" ("TenantId", "OccurredAt");
```

```ts
const MonthKey = (D: Date) => `${D.getUTCFullYear()}_${String(D.getUTCMonth() + 1).padStart(2, "0")}`
const MonthStart = (Y: number, M: number) => new Date(Date.UTC(Y, M, 1)).toISOString()

export async function EnsureEventPartitions(MonthsAhead = 3) {
  await db.transaction(async (Tx) => {
    const [Lock] = await Tx.execute<{ Got: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtext('EnsureEventPartitions')) AS "Got"`)
    if (!Lock.Got) return
    await Tx.execute(sql`SET LOCAL lock_timeout = '5s'`)
    const Now = new Date()
    for (let I = 0; I <= MonthsAhead; I++) {
      const Y = Now.getUTCFullYear(), M = Now.getUTCMonth() + I
      const Key = MonthKey(new Date(Date.UTC(Y, M, 1)))
      if (!/^\d{4}_\d{2}$/.test(Key)) throw new Error("bad partition key")
      await Tx.execute(sql`CREATE TABLE IF NOT EXISTS ${sql.identifier(`Events_${Key}`)} PARTITION OF "Events"
        FOR VALUES FROM (${sql.raw(`'${MonthStart(Y, M)}'`)}) TO (${sql.raw(`'${MonthStart(Y, M + 1)}'`)})`)
    }
  })
}

export async function DropExpiredEventPartitions(KeepMonths: number) {
  if (!Number.isInteger(KeepMonths) || KeepMonths < 1 || KeepMonths > 120) throw new Error("bad retention")
  const Now = new Date()
  const Cutoff = MonthKey(new Date(Date.UTC(Now.getUTCFullYear(), Now.getUTCMonth() - KeepMonths, 1)))
  const Parts = await db.execute<{ Name: string; Attached: boolean; Pending: boolean | null }>(sql`
    SELECT C.relname AS "Name", I.inhrelid IS NOT NULL AS "Attached", I.inhdetachpending AS "Pending"
    FROM pg_class C LEFT JOIN pg_inherits I ON I.inhrelid = C.oid AND I.inhparent = '"Events"'::regclass
    WHERE C.relkind = 'r' AND C.relnamespace = 'public'::regnamespace AND C.relname ~ '^Events_\\d{4}_\\d{2}$'
    ORDER BY I.inhdetachpending IS TRUE DESC, C.relname`)
  for (const { Name, Attached, Pending } of Parts) {
    if (!Pending && Name.slice(7) >= Cutoff) continue
    if (Pending) await db.execute(sql`ALTER TABLE "Events" DETACH PARTITION ${sql.identifier(Name)} FINALIZE`)
    else if (Attached) await db.execute(sql`ALTER TABLE "Events" DETACH PARTITION ${sql.identifier(Name)} CONCURRENTLY`)
    await db.execute(sql`DROP TABLE ${sql.identifier(Name)}`)
  }
}
```

The bounds are ISO strings the job builds from `Date.UTC`, never input, which is why `sql.raw` is safe there. `DETACH … CONCURRENTLY` cannot run inside a transaction block, so the drop job runs its statements one by one. It lists month tables from `pg_class`, not only attached ones, so a run that died mid-way is finished next time: a detach left pending (`inhdetachpending`) is completed first with `FINALIZE` (while one is pending, every other `DETACH … CONCURRENTLY` on the parent fails), a detached but not dropped table is dropped. Archive before the drop when the policy requires it.

Other stacks: `pg_partman` does the same create/drop loop as an extension when the host allows it; the rules above still apply.

## Verify

- [ ] `[M]` `EXPLAIN` of the main list query shows only the months in its range (`Subplans Removed` or only the matching partitions).
- [ ] `[M]` An event time two years ahead returns `400`, not a database error.
- [ ] `[S]` `SELECT count(*) FROM pg_inherits` for `Events` shows at least two partitions beyond the current month.
- [ ] `[S]` Running the partition job twice at once creates each month once.
- [ ] `[A]` Converted table: old rows readable through the parent, new rows in monthly partitions, no long lock during the swap.

## Pitfalls

- **A `DEFAULT` partition "for safety"** → stray rows block the next month and concurrent detach → validate times at the edge, create ahead.
- **Partitioning by `TenantId` to "isolate tenants"** → thousands of partitions, slow planning → time range plus tenant index.
- **`DELETE … WHERE "OccurredAt" < …` on a partitioned table** → the same bloat partitioning was meant to avoid → detach and drop.
- **Unique key without the time column** → migration fails → include it, or dedupe in a side table.

## Related

`devops/postgres-ops.md` · `quality/performance/full-table-scans.md` · `quality/performance/vacuum-bloat.md` · `backend/data/data-retention.md` · `backend/data/archiving-cold-data.md` · `backend/data/migrations.md` · `backend/data/time-zones.md`
