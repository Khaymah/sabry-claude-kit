# Long jobs: progress and resume

- **Situation:** a job that runs for minutes or hours (reprice 2M products, send 50,000 invoices, re-index, recalculate balances, migrate files), "the job restarted from zero after the deploy", "half the products got the increase twice", progress stuck at 63%, cancelling a running job, a job killed by the queue's expiry.
- **Skip when:** the job finishes in seconds. The HTTP side (`202`, status route, cancel endpoint, result download, per-tenant caps): `backend/api/long-running-operations.md`. A file import's own resume and revert: `backend/files/idempotent-imports.md`.
- **Decision:** a long job is a loop of small chunks over a fixed, keyset-ordered set; each chunk's writes, its checkpoint (`Cursor`, `Processed`, `HeartbeatAt`) and the cancel check commit in one transaction that locks the `Operations` row, so a crash loses at most one uncommitted chunk and never repeats a committed one; after a time budget the job enqueues its own continuation in that same transaction and exits. Chunk size, budget and names are defaults when the project has none; the project's job runner wins. Checkpoint in the chunk's transaction, tenant filter on every chunk and idempotent external effects are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One long job type: chunked loop with a committed cursor |
| Standard | Several long jobs, deploys during runs: time budget with continuation, progress, cancel, error rows |
| Advanced | Very large sets: parallel partitions by id range, throughput metrics and ETA |

## Rules

### Minimum — always, never cut

- Define the set once at the start and store it: filter plus an upper bound (`UpTo` = the largest `Id` at start, read with `ORDER BY "Id" DESC LIMIT 1`: PostgreSQL has no `max(uuid)`), so rows created during the run do not stretch it forever. This needs time-ordered ids (UUIDv7, identity); with random v4 ids store `StartedAt` and filter `"CreatedAt" <= StartedAt` instead.
- Walk it by keyset (`"Id" > Cursor ORDER BY "Id" LIMIT 500`), never `OFFSET`: rows deleted or inserted mid-run would skip or repeat items.
- One chunk = one transaction: lock the `Operations` row (`FOR UPDATE`), do the chunk's writes in set-based statements, write the new `Cursor` and `Processed`, commit. A cursor stored in memory or committed separately repeats or skips a chunk after a crash.
- Every chunk's queries carry the tenant from the operation row, and the job sets the tenant context (RLS) per transaction.
- Effects outside the database (emails, provider calls) are `Outbox` rows written in the chunk's transaction (`Enqueue` / `EnqueueMany`, `backend/reliability/background-jobs.md`) with `DedupeKey` = `<OperationId>:<ItemId>`, never direct calls inside the loop.

### Standard — adds

- Time budget per run (default 5 minutes, below the queue's expiry and the shutdown deadline): when it is used up, the chunk's transaction also enqueues the continuation with `DedupeKey` = `<OperationId>:Run:<ChunkNumber>`, and the run exits; a deploy then waits for one chunk, not for the whole job (`quality/reliability/graceful-shutdown.md`).
- `HeartbeatAt` is set per chunk; the sweeper of `backend/api/long-running-operations.md` re-enqueues a `Running` operation whose heartbeat is older than 10 minutes, and the new run continues from `Cursor`.
- Cancel is read inside the chunk's transaction (status `Cancelling` → set `Cancelled`, stop); effects of committed chunks stay, and the result says how many were done.
- `Total` is counted once at start (exact `count(*)` up to 1M rows on an index, else an estimate marked as such); `Processed` never exceeds it; the percentage shown is `Processed / Total`.
- An item that fails validation or a business rule goes to `OperationErrors(OperationId, TenantId, ItemId, Code)` and the loop continues; more than 1,000 errors → the operation fails with `TOO_MANY_ERRORS`.

### Advanced — adds

- Very large sets are split into id ranges at start, one continuation chain per range, each with its own cursor row; the operation is done when all ranges are.
- Throughput (items/s per chunk) and an ETA are stored with the progress.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Deploy sends `SIGTERM` while chunk 812 is running | The chunk's transaction rolls back or commits whole; the worker exits; the sweeper or the queue's retry continues at chunk 812, and every product gets the increase exactly once |
| Invoice-email job: the chunk committed, then the email job died after the provider accepted the message | The chunk is never rerun (cursor committed); the email job retries with the same `<OperationId>:<ItemId>` key sent to the provider as its idempotency key, so one email |
| 3,000 products created during a 40-minute reprice | `Id > UpTo` (UUIDv7 ids) → not touched; the summary states the cut-off |
| A product deleted mid-run | Not returned by the next chunk's query; nothing fails |
| One item always throws (bad data) | Recorded in `OperationErrors` with its code; the loop continues; the item is not retried forever |
| User cancels at 63% | The next chunk sees `Cancelling`, sets `Cancelled` with `Processed` at 63% of `Total`; committed changes stay and are listed |
| Attacker: cancel or read progress of another tenant's operation | `404 OPERATION_NOT_FOUND` from the tenant- and actor-scoped routes; the job itself only reads the operation by `(TenantId, Id)` |
| The queue expires a job that ran 20 minutes | Never reached: each run stops after its 5-minute budget and continues in a new job |
| Data at 100×: 5M products, chunks of 500 | 10,000 chunks walked on index `("TenantId", "CategoryId", "Id")` (the primary key alone would scan other tenants' rows), each a bounded `UPDATE … WHERE "Id" IN (…)`; memory flat; a continuation every 5 minutes; progress writes per chunk, not per item |
| Twice / parallel: the continuation and a sweeper re-enqueue run at the same time | Both lock the `Operations` row per chunk; the second waits, then reads the advanced `Cursor`, so no chunk runs twice |

## Example — Standard, Bun + Drizzle

```ts
const ChunkSize = 500
const BudgetMs = 5 * 60_000

export async function RunReprice(OperationId: string, TenantId: string) {
  const Started = performance.now()
  for (;;) {
    const Step = await InTenant(TenantId, async (Tx) => {
      const [Op] = await Tx.select().from(Operations)
        .where(and(eq(Operations.TenantId, TenantId), eq(Operations.Id, OperationId), inArray(Operations.Status, ["Running", "Cancelling"])))
        .for("update")
      if (!Op) return "Stop"
      if (Op.Status === "Cancelling") {
        await Tx.update(Operations).set({ Status: "Cancelled", FinishedAt: sql`now()` }).where(and(eq(Operations.TenantId, TenantId), eq(Operations.Id, OperationId)))
        return "Stop"
      }
      const Input = RepriceInput.parse(Op.Input)
      const Cursor = RepriceCursor.parse(Op.Cursor)
      const Done = await Tx.execute<{ Id: string }>(sql`
        UPDATE "Products" SET "PriceMinor" = ("PriceMinor" * (10000 + ${Input.Bps}) + 5000) / 10000
        WHERE "Id" IN (
          SELECT "Id" FROM "Products"
          WHERE "TenantId" = ${TenantId} AND "CategoryId" = ${Input.CategoryId} AND "IsDeleted" = false
            AND "Id" > ${Cursor.LastId} AND "Id" <= ${Cursor.UpTo}
          ORDER BY "Id" LIMIT ${ChunkSize})
        AND "TenantId" = ${TenantId}
        RETURNING "Id"`)
      if (!Done.length) {
        await Tx.update(Operations).set({ Status: "Succeeded", FinishedAt: sql`now()` }).where(and(eq(Operations.TenantId, TenantId), eq(Operations.Id, OperationId)))
        return "Stop"
      }
      const LastId = Done.map((R) => R.Id).sort().at(-1)!
      const Yield = performance.now() - Started > BudgetMs
      await Tx.update(Operations)
        .set({ Cursor: { ...Cursor, LastId, Chunk: Cursor.Chunk + 1 }, Processed: sql`${Operations.Processed} + ${Done.length}`, HeartbeatAt: sql`now()` })
        .where(and(eq(Operations.TenantId, TenantId), eq(Operations.Id, OperationId)))
      if (Yield) await EnqueueMany(Tx, TenantId, [{ Name: "Operations.Reprice", Data: { OperationId }, DedupeKey: `${OperationId}:Run:${Cursor.Chunk + 1}` }])
      return Yield ? "Stop" : "Next"
    })
    if (Step === "Stop") return
  }
}
```

`Cursor jsonb` is a column this file adds to the `Operations` row of `backend/api/long-running-operations.md`; `InTenant` is the tenant transaction of `backend/data/multi-tenancy.md`. The first run (after `ClaimOperation` moves `Queued → Running`) stores `Cursor = { LastId: <nil uuid>, UpTo: <largest Id at start>, Chunk: 0 }`; a continuation job calls `RunReprice` directly, since the row is already `Running`. Ids sort as text the same way PostgreSQL compares uuids (lowercase hex), so `sort().at(-1)` is the chunk's largest id. Each chunk is its own transaction, so `now()` is fresh per heartbeat; in one long transaction it would stay at the start time (`clock_timestamp()` there).

Other stacks: Laravel `chunkById` inside a job that re-dispatches itself; Sidekiq Iteration / `job-iteration` gem, which implements the same cursor-and-interrupt model.

## Verify

- [ ] `[M]` Kill the worker at a random chunk and restart: every product is repriced exactly once (sum check against expected).
- [ ] `[M]` `grep` finds no `OFFSET` in long-job loops.
- [ ] `[S]` A deploy during a run finishes the current chunk and the job continues within the sweeper interval.
- [ ] `[S]` Cancel at ~50% stops within one chunk with exact `Processed`.
- [ ] `[A]` Parallel ranges finish with the same result as a single chain.

## Pitfalls

- **Cursor saved after the chunk in a separate statement** → crash between them repeats the chunk (double price increase) → same transaction.
- **One transaction for the whole job** → hours of locks, bloat, nothing saved on crash → one transaction per chunk.
- **Progress update per item** → thousands of writes per second on one row → once per chunk.

## Related

`backend/api/long-running-operations.md` · `backend/reliability/background-jobs.md` · `backend/files/idempotent-imports.md` · `backend/workflows/bulk-operations.md` · `quality/reliability/graceful-shutdown.md`
