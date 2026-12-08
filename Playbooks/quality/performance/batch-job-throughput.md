# Batch job throughput

- **Situation:** "the nightly job takes 6 hours", a recompute that runs into the morning and slows the app, a sync of 50,000 products to a marketplace that takes all day, "process 2 million customers", choosing a chunk size, running a batch in parallel, a batch job that does three queries per row.
- **Skip when:** checkpoints, resume, cancel and progress of a long job: `backend/reliability/long-jobs-progress-resume.md` (this file is only about speed). Loading files: `backend/data/bulk-upsert-copy.md`. A job per item fed by a queue: `quality/performance/queue-throughput.md`.
- **Decision:** a batch job gets its speed from set-based chunks, not from more workers: each chunk reads everything it needs in one statement and writes each table once (no query or await per row), writes only rows that changed, is sized by time (target about 0.5 s, between 100 and 10,000 rows), and runs in at most 4 disjoint key ranges in parallel on the jobs pool; external calls go through bulk endpoints at the provider's rate; every chunk logs rows per second and the ETA, and the job pauses between chunks while the app is under pressure. Sizes, targets and limits are defaults when the project has its own; the tenant filter on every chunk statement is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any batch over thousands of rows: set-based chunks, no per-row queries, change guard |
| Standard | Jobs over a million rows or near a time window: time-sized chunks, rows/s and ETA, throttling, bulk provider calls |
| Advanced | Jobs that must finish in a fixed window: parallel key ranges, a separate jobs role and pool, window alerts |

## Rules

### Minimum — always, never cut

- A chunk is one keyset slice (`"Id" > $After AND "Id" <= $UpTo ORDER BY "Id" LIMIT $Size`) processed by a few set-based statements (`INSERT … SELECT … GROUP BY`, `UPDATE … FROM (VALUES …)`), never a `for` loop with a query per row.
- Data a chunk needs from other tables is read in the same statement (join or CTE) or one `inArray` query per table, grouped in memory with a `Map` (`quality/performance/round-trips.md`).
- Writes carry a change guard (`IS DISTINCT FROM`): a nightly recompute that rewrites unchanged rows costs WAL, bloat, triggers and replica lag for nothing.
- Every statement of a chunk filters by the tenant of the job; a chunk never spans tenants.
- The job runs on the jobs role and pool (`quality/performance/connection-pooling.md`), never borrowing web connections.

### Standard — adds

- Size chunks by time: start at 1,000 rows, then `Size × 500 ms / LastChunkMs`, at most doubling per step, between 100 and 10,000. A chunk over 10 s is a bug in the query, not a size problem.
- Log per chunk: rows, milliseconds, rows/s, and the ETA from the remaining keys; store them with the operation's progress.
- Throttle between chunks: when the app's p95 or replica lag passes its threshold (default 30 s lag), sleep 2 s before the next chunk; the job finishes later instead of slowing users.
- External systems: the provider's bulk endpoint (100 items per call when offered), calls at a fixed rate below its limit, done outside database transactions through the outbox or a queue (`backend/reliability/outbound-calls.md`).
- Recompute only what changed when the source can tell (rows with `UpdatedAt` after the last run, dirty markers), not the whole table every night.

### Advanced — adds

- Parallel ranges: split the key space once at start (`percentile_disc` over the job's ids into 4 boundaries, stored as range rows), each range a continuation chain claimed with a lease (`backend/data/queue-tables-skip-locked.md`); never more than 4 ranges or half the jobs pool.
- An alert fires when the ETA passes the end of the agreed batch window (`quality/performance/cron-batch-windows.md`), before the window is missed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 2M customers, 3 queries per customer in a loop | Replaced by chunks of about 1,000 with one statement each: about 2,000 statements instead of 6M round trips; hours become minutes |
| One chunk of big customers takes 4 s | Next size is about 125; chunks drift back toward 0.5 s as data changes |
| A batch of 8 parallel ranges with a jobs pool of 5 | Not allowed: at most 4 ranges and never more than half the pool, so the job cannot starve its own checkpoints or other jobs |
| Sync of 50,000 products to a marketplace at 10 requests/s | 500 bulk calls of 100 at the provider's rate, about a minute of calls, instead of 50,000 single calls over 83 minutes |
| The nightly job is still running at 09:00 when users arrive | Throttling sees p95 over budget and slows; the ETA alert already fired at night; the next run uses dirty markers to do less |
| Most rows unchanged since last night | The change guard writes only the changed ones; WAL and replica lag stay small |
| Attacker: an admin of tenant B starts a recompute with tenant A's operation id | `404 OPERATION_NOT_FOUND` from the tenant-scoped route; the job reads its tenant from the operation row, never from the request |
| A range's lease expires because its worker died | Another worker claims the range and continues from its committed cursor (`backend/reliability/long-jobs-progress-resume.md`) |
| Data at 100×: 20M customers | 4 ranges × about 5,000 rows/s each, about 17 minutes; memory flat because each chunk holds at most 10,000 ids |
| Twice / parallel: the scheduler fires the nightly job twice | The `Operations` partial unique index `("TenantId", "Type", "InputHash") WHERE "Status" IN ('Queued', 'Running')` (`backend/api/long-running-operations.md`, the day in the input) returns the running operation and the second start exits; each chunk locks its range row, so no range runs twice at once |

## Example — Standard, Bun + Drizzle

```ts
const TargetMs = 500
const ZeroUuid = "00000000-0000-0000-0000-000000000000"

async function RecomputeChunk(Tx: TTx, TenantId: string, After: string, UpTo: string, Size: number) {
  const [Row] = await Tx.execute<{ N: number; Last: string | null }>(sql`
    WITH "Batch" AS (
      SELECT "Id" FROM "Customers"
      WHERE "TenantId" = ${TenantId} AND "Id" > ${After} AND "Id" <= ${UpTo}
      ORDER BY "Id" LIMIT ${Size}
    ), "Agg" AS (
      SELECT B."Id" AS "CustomerId", count(O."Id")::int AS "OrdersCount", coalesce(sum(O."TotalMinor"), 0)::bigint AS "SpentMinor"
      FROM "Batch" B
      LEFT JOIN "Orders" O ON O."TenantId" = ${TenantId} AND O."CustomerId" = B."Id" AND O."Status" = 'Paid'
      GROUP BY B."Id"
    ), "Written" AS (
      INSERT INTO "CustomerStats" ("TenantId", "CustomerId", "OrdersCount", "SpentMinor", "UpdatedAt")
      SELECT ${TenantId}::uuid, "CustomerId", "OrdersCount", "SpentMinor", now() FROM "Agg"
      ON CONFLICT ("TenantId", "CustomerId") DO UPDATE
        SET "OrdersCount" = excluded."OrdersCount", "SpentMinor" = excluded."SpentMinor", "UpdatedAt" = now()
        WHERE ("CustomerStats"."OrdersCount", "CustomerStats"."SpentMinor") IS DISTINCT FROM (excluded."OrdersCount", excluded."SpentMinor")
    )
    SELECT (SELECT count(*) FROM "Batch")::int AS "N", (SELECT "Id"::text FROM "Batch" ORDER BY "Id" DESC LIMIT 1) AS "Last"`)
  return Row
}

export async function RunStatsRange(RangeId: string, TenantId: string, UpTo: string) {
  let Size = 1_000
  for (;;) {
    const Started = performance.now()
    // eslint-disable-next-line no-await-in-loop -- one chunk per transaction, sequential by design
    const Done = await db.transaction(async (Tx) => {
      const [Range] = await Tx.select({ Cursor: JobRanges.Cursor }).from(JobRanges)
        .where(and(eq(JobRanges.TenantId, TenantId), eq(JobRanges.Id, RangeId))).for("update")
      if (!Range) return 0
      const Chunk = await RecomputeChunk(Tx, TenantId, Range.Cursor ?? ZeroUuid, UpTo, Size)
      if (Chunk.N === 0 || !Chunk.Last) return 0
      await Tx.update(JobRanges).set({ Cursor: Chunk.Last, Processed: sql`${JobRanges.Processed} + ${Chunk.N}`, HeartbeatAt: sql`now()` })
        .where(and(eq(JobRanges.TenantId, TenantId), eq(JobRanges.Id, RangeId)))
      return Chunk.N
    })
    if (Done === 0) return
    const Ms = performance.now() - Started
    Logger.info({ RangeId, Rows: Done, Ms: Math.round(Ms), RowsPerSecond: Math.round((Done * 1_000) / Ms) }, "stats chunk")
    Size = Math.max(100, Math.min(10_000, Size * 2, Math.round((Size * TargetMs) / Math.max(Ms, 1))))
    // eslint-disable-next-line no-await-in-loop -- back off while the app is under pressure
    if (await AppUnderPressure()) await Bun.sleep(2_000)
  }
}
```

`JobRanges(TenantId, Id, OperationId, Cursor, UpTo, Processed, HeartbeatAt)` is the per-range cursor row of `backend/reliability/long-jobs-progress-resume.md` Advanced, created at start; the cursor commits with the chunk's writes, and cancel and lease stay as that file defines them. The chunk SQL ran on PostgreSQL 16 (200k customers, 2M orders): 5,000 rows per chunk in 0.1–0.2 s, and a second run over unchanged data wrote no row. `AppUnderPressure` reads the project's metrics (API p95, replica lag). The ids are uuids; ranges are compared as uuids, so the zero uuid starts the walk. Indexes: `Customers ("TenantId", "Id")` and `Orders ("TenantId", "CustomerId", "Status") INCLUDE ("TotalMinor")`.

Other stacks: Laravel `chunkById()` with one set-based `DB::statement` per chunk instead of Eloquent saves per model; Python `psycopg` `execute_values` for the same shape.

## Verify

- [ ] `[M]` The job's handler contains no query inside a per-row loop (review and the query-count test of `quality/performance/query-performance.md` on a 50-row and a 1,000-row chunk).
- [ ] `[M]` A second run with no source changes writes 0 rows (`RETURNING` or `n_tup_upd` unchanged).
- [ ] `[S]` Logs show rows/s and ETA per chunk; chunk time stays near 0.5 s on the production-sized seed.
- [ ] `[S]` With replica lag forced above 30 s, the job pauses between chunks.
- [ ] `[A]` Four ranges together finish the 20M seed within the window, and the ETA alert fires when a range is slowed artificially.

## Pitfalls

- **ORM save per entity in a loop** → millions of round trips and triggers → set-based statement per chunk.
- **Fixed chunk of 50,000** → long transactions and lock waits on big tenants → time-sized chunks.
- **More parallel workers on a database-bound job** → contention and a slower app → set-based first, then at most 4 ranges.
- **Recomputing every row nightly** → work grows with history → change guard and dirty markers.

## Related

`backend/reliability/long-jobs-progress-resume.md` · `quality/performance/round-trips.md` · `backend/data/bulk-upsert-copy.md` · `backend/data/queue-tables-skip-locked.md` · `backend/data/denormalised-counters.md` · `quality/performance/long-transactions.md` · `backend/workflows/scheduled-jobs.md` · `quality/performance/cron-batch-windows.md`
