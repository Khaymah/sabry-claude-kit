# Work queues in a table (SKIP LOCKED)

- **Situation:** rows that are themselves the work: orders to push to an ERP, products to sync to a marketplace, documents waiting for the e-invoice API, rows to geocode; several workers must split them without taking the same row twice; "a worker died and its rows stayed stuck", "one tenant's backlog blocks everyone".
- **Skip when:** the work is a generic job (email, PDF, webhook): use the queue (`backend/reliability/background-jobs.md`). Side effects of a write: `architecture/events-side-effects.md` already claims outbox rows this way.
- **Decision:** a pending row is claimed by one short statement, `UPDATE … SET Status = 'Running', ClaimId = <new uuid>, LeaseUntil = now() + lease, Attempts = Attempts + 1 WHERE Id IN (SELECT … due … ORDER BY … LIMIT n FOR UPDATE SKIP LOCKED) RETURNING`, committed at once; the work runs outside any transaction; completion and failure are conditional updates that match the `ClaimId`; a row whose lease expired is claimable again; after the attempt limit it is `Dead` and visible. Lease length, batch size and attempt limit are defaults when the project has its own; tenant scoping and idempotent work are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One worker type, a few thousand rows a day: claim, lease, attempts, dead state |
| Standard | Several workers or servers: claim token, backoff, per-tenant fairness, cleanup of done rows |
| Advanced | Millions of rows a day: partitioned or separate queue table, priorities, `LISTEN/NOTIFY` wake-ups |

## Rules

### Minimum — always, never cut

- Never hold the `FOR UPDATE` transaction while calling the provider: claim and commit, work, then a separate update. A transaction open during network calls holds locks and a pool connection (`quality/performance/connection-pooling.md`).
- The claim is one statement with `FOR UPDATE SKIP LOCKED` in the subquery and `LIMIT` (default 20); two workers polling at once get disjoint rows.
- With a join in the claim query, write `FOR UPDATE OF "Q" SKIP LOCKED`, or the joined tables' rows are locked too.
- Every claimed row carries a lease (`LeaseUntil`, default 5 min, longer than the slowest normal run); the due condition is `(Status = 'Pending' AND AvailableAt <= now()) OR (Status = 'Running' AND LeaseUntil < now())`.
- Work is idempotent: a row may be processed twice after a lease expiry (provider idempotency key = the row id plus its revision, `backend/reliability/idempotency.md`).
- The worker sets the tenant context from the claimed row's `TenantId` before loading anything else, and every load filters by it.
- `SKIP LOCKED` gives an incomplete view on purpose: never use it for checks like "is there any pending row?" or for counts.

### Standard — adds

- A `ClaimId` set on each claim; complete and fail update `WHERE "Id" = $1 AND "ClaimId" = $2`. A worker whose lease expired and was reclaimed matches nothing and discards its result.
- Failure: `Status = 'Pending'`, `AvailableAt = now() + 30 s × 2^Attempts` (capped at 1 h), `LastError` (code and short message, no payload or secrets); at `Attempts >= 8` → `Dead`, alerted, retryable by an operator (`backend/reliability/retries-dead-letters.md`).
- Partial index for the poll: `(AvailableAt, Id) WHERE Status = 'Pending'` and `(LeaseUntil) WHERE Status = 'Running'`; done rows never sit in the hot index.
- Done rows are deleted or moved by a daily batched job (keep N days for support), so the table stays small and vacuum keeps up (`quality/performance/vacuum-bloat.md`).
- Fairness: the claim takes at most `k` rows per tenant per poll (window function over the due rows), so one tenant's 1M-row backlog cannot starve others.
- One pending row per entity and purpose: unique `(TenantId, EntityId, Purpose) WHERE Status = 'Pending'`; a new change upserts on it and bumps `Revision`; a change while the row is `Running` inserts a fresh `Pending` row, so the running sync never misses it.

### Advanced — adds

- `NOTIFY` on insert wakes idle workers; polling every few seconds stays as the safety net.
- `Priority` column first in the claim's `ORDER BY` and the index.
- Very high volume: a separate queue table per purpose or time partitions dropped whole.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two workers poll at the same millisecond | `SKIP LOCKED` gives them disjoint rows; neither waits for the other |
| Worker crashes after claiming 20 rows | Rows stay `Running` until `LeaseUntil`, then the next poll reclaims them with `Attempts + 1` |
| Worker A's lease expires, B reclaims, A finishes later | A's complete matches no row (`ClaimId` changed) and is dropped; B's result stands; the provider call was idempotent |
| Provider returns 400 for one row on every attempt | Backoff 30 s, 60 s, 120 s …; after 8 attempts `Dead` with `LastError`, alert; other rows keep flowing |
| Tenant A enqueues 1,000,000 rows, tenant B enqueues 10 | Each poll takes at most 5 rows per tenant; B's 10 finish within the next two polls |
| A claimed row belongs to a tenant that was suspended | Worker loads the tenant, finds it inactive, marks the row `Skipped` with a reason; never processes it with another tenant's context |
| Forged row inserted with another tenant's `EntityId` | The worker loads the entity by `(TenantId, EntityId)` from the row, finds nothing, marks it `Dead` with `ENTITY_NOT_FOUND` |
| Data at 100×: 10M done rows, 50k pending | Partial index holds only the 50k; the claim reads ~20 index entries; done rows purged nightly in 10k batches |
| Same product edited 5 times while its sync row is pending | One pending row, `Revision` 5; one sync sends the latest data |
| Twice / parallel: a row is due and an operator presses "retry" while a worker claims it | The retry is `UPDATE … WHERE Status = 'Dead'`, so it does nothing to a running row; the claim is the only path to `Running` |

## Example — Standard, Bun + Drizzle

```ts
export async function ClaimSyncRows(Purpose: string, Limit = 20, PerTenant = 5) {
  const ClaimId = crypto.randomUUID()
  return db.execute<{ Id: string; TenantId: string; EntityId: string; Revision: number; ClaimId: string }>(sql`
    UPDATE "SyncQueue" Q
    SET "Status" = 'Running', "ClaimId" = ${ClaimId}, "LeaseUntil" = now() + interval '5 minutes', "Attempts" = Q."Attempts" + 1
    WHERE Q."Id" IN (
      SELECT "Id" FROM (
        SELECT C."Id", row_number() OVER (PARTITION BY C."TenantId" ORDER BY C."AvailableAt", C."Id") AS "Rank", C."AvailableAt"
        FROM (
          SELECT "Id", "TenantId", "AvailableAt" FROM "SyncQueue"
          WHERE "Purpose" = ${Purpose}
            AND (("Status" = 'Pending' AND "AvailableAt" <= now()) OR ("Status" = 'Running' AND "LeaseUntil" < now()))
          ORDER BY "AvailableAt", "Id"
          LIMIT ${Limit * 20}
          FOR UPDATE SKIP LOCKED
        ) C
      ) R
      WHERE R."Rank" <= ${PerTenant}
      ORDER BY R."AvailableAt", R."Id"
      LIMIT ${Limit}
    )
    RETURNING Q."Id", Q."TenantId", Q."EntityId", Q."Revision", Q."ClaimId"`)
}

export async function CompleteSyncRow(Id: string, ClaimId: string) {
  const Done = await db.update(SyncQueue).set({ Status: "Done", LeaseUntil: null, DoneAt: sql`now()` })
    .where(and(eq(SyncQueue.Id, Id), eq(SyncQueue.ClaimId, ClaimId), eq(SyncQueue.Status, "Running")))
    .returning({ Id: SyncQueue.Id })
  return Done.length === 1
}

export async function FailSyncRow(Id: string, ClaimId: string, Code: string) {
  await db.update(SyncQueue).set({
    Status: sql`CASE WHEN "Attempts" >= 8 THEN 'Dead' ELSE 'Pending' END`,
    AvailableAt: sql`now() + least(interval '1 hour', interval '30 seconds' * power(2, "Attempts"))`,
    LastError: Code.slice(0, 200), LeaseUntil: null,
  }).where(and(eq(SyncQueue.Id, Id), eq(SyncQueue.ClaimId, ClaimId), eq(SyncQueue.Status, "Running")))
}
```

The inner query locks a bounded candidate set (20× the batch) with `SKIP LOCKED`; the window then keeps at most `PerTenant` per tenant. Candidates locked but not chosen are released at commit, which is immediate because the claim is one autocommitted statement. The worker then runs each row inside `InTenant(Row.TenantId, …)` and calls `CompleteSyncRow` or `FailSyncRow`.

Other stacks: the same SQL works from any driver; Laravel and Rails have `lock('FOR UPDATE SKIP LOCKED')` / `lock("FOR UPDATE SKIP LOCKED")`; `graphile-worker` and `pg-boss` implement this pattern for generic jobs.

## Verify

- [ ] `[M]` No provider call happens between the claim and its commit (the claim is a single statement).
- [ ] `[M]` Killing a worker mid-batch: rows are reclaimed after the lease and processed once more without duplicate effects.
- [ ] `[S]` A stale `ClaimId` cannot complete a row (test).
- [ ] `[S]` With one tenant's 100k backlog, another tenant's row finishes within two polls.
- [ ] `[A]` A new row is picked up within 1 s through `NOTIFY`.

## Pitfalls

- **`SELECT … FOR UPDATE SKIP LOCKED` then work inside the same transaction** → locks and connections held for minutes → claim, commit, work.
- **Status flag without a lease** → rows stuck in `Running` forever after a crash → `LeaseUntil` reclaim.
- **No claim token** → a slow worker overwrites a newer result → `ClaimId` in every completion.

## Related

`backend/reliability/background-jobs.md` · `architecture/events-side-effects.md` · `backend/reliability/retries-dead-letters.md` · `backend/data/advisory-locks.md` · `quality/performance/vacuum-bloat.md`
