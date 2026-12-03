# Postgres advisory locks

- **Situation:** "only one of these may run at a time" where there is no single row to lock: one recompute per tenant and day, one sync per feed, one structure change per tree, a per-user cap checked by counting, a migration runner, a leader among several servers; "the lock never got released", advisory locks behind PgBouncer.
- **Skip when:** a row exists that every writer touches (lock it with `FOR UPDATE` or a conditional `UPDATE`, `backend/data/concurrency.md`), or a unique constraint can say "only one" (`backend/data/unique-business-keys.md`). Long work that outlives a transaction: a lease row (`backend/data/queue-tables-skip-locked.md`, `backend/reliability/distributed-locks.md` Leases).
- **Decision:** advisory locks are transaction-scoped (`pg_advisory_xact_lock` to wait, `pg_try_advisory_xact_lock` to skip), taken before the read that decides the write, keyed by a two-part key (a registered namespace number plus a hash of the tenant and resource), and released by commit or rollback; session locks are used only for leader election on a dedicated direct connection. Namespace numbers, timeouts and codes are defaults when the project has its own; locking before the deciding read and the tenant in the key are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A job or action that must not overlap itself: `try` lock in its transaction |
| Standard | Several call sites: one `LockKey` helper, namespace registry, `lock_timeout`, lock-order rule |
| Advanced | Leader election, many servers, PgBouncer in transaction mode, lock monitoring |

## Rules

### Minimum — always, never cut

- Use the `_xact_` forms inside a transaction: commit or rollback releases them, even on a crash. A session lock (`pg_advisory_lock`) on a pooled connection survives into the next request, and behind PgBouncer in transaction mode its unlock lands on another server connection (`quality/performance/connection-pooling.md`).
- Take the lock first, then read and decide: a lock taken after the count or existence check protects nothing.
- Every writer on that path takes the same lock through the same helper; a lock that one code path skips is not a lock.
- The key includes `TenantId` (and the resource id), so one tenant's work never waits for another's and a tenant cannot block others by spamming an action.
- Advisory locks exist only on the server that took them: never take one through a replica client (`ReportDb`), which excludes nothing on the primary.
- Waiting locks in request paths are bounded: `SET LOCAL lock_timeout = '2s'`; a timeout (`55P03`) becomes `409 OPERATION_IN_PROGRESS` (default code) rather than a hanging request.

### Standard — adds

- Keys are two `int4`s: a namespace from one registry in code (`LockNs.CategoryTree = 1001`) and `hashtext(TenantId || ':' || ResourceId)`. Hash collisions only make two unrelated resources wait for each other, never corrupt data; the namespace stops two features from colliding. The one-`bigint` and two-`int4` key spaces do not overlap, so pick one form for the project.
- A job that must not overlap uses `pg_try_advisory_xact_lock`: `false` → log and exit, no retry storm. A request that must serialise uses the waiting form with `lock_timeout`.
- Several advisory locks in one transaction are taken in sorted key order, and before any row locks, so two transactions cannot deadlock (`40P01`).
- Never one lock per item for large sets: each held lock uses shared lock-table memory (`max_locks_per_transaction`); 50,000 locks in one transaction ends in `out of shared memory`. Lock the parent (tenant, import, tree) instead.
- The protected transaction stays short. Work that needs minutes holds a lease row, not an open transaction (vacuum and `idle_in_transaction_session_timeout` suffer otherwise).

### Advanced — adds

- Leader election (one scheduler among N servers): a session `pg_try_advisory_lock` on a connection reserved for it (postgres.js `sql.reserve()`), directly to Postgres, not through PgBouncer; the leader checks the connection every few seconds and stops leading the moment it drops. A leader whose writes must never overlap a successor's needs fencing tokens: `backend/reliability/single-runner-leader.md`.
- Monitoring: `SELECT objid, pid, granted FROM pg_locks WHERE locktype = 'advisory'` on the admin page; alert when a waiter has waited over a minute.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two "recalculate segment" jobs for the same tenant start at once | The second's `pg_try_advisory_xact_lock` returns `false`; it logs and exits; one recompute runs |
| Two users create a 4th export while the cap is 3, in parallel | Both wait on the tenant + export lock; the first counts 2, inserts, commits; the second counts 3 and gets `429 OPERATIONS_LIMIT` (`backend/api/long-running-operations.md`) |
| Lock taken after `SELECT count(*)` | Both requests count 2 before either locks; cap exceeded. Lock first, then count (code review rule) |
| A request waits for a lock held by a slow tree move | After 2 s: `409 OPERATION_IN_PROGRESS`, the client retries; never a 30 s hang holding a pool connection |
| Worker process killed while holding the lock | The connection closes, the transaction aborts, the lock is gone; no manual cleanup |
| Session lock used through PgBouncer transaction mode | Unlock runs on another server connection, the lock sticks until that connection closes; replaced by the `_xact_` form |
| Tenant A triggers 1,000 tree moves per second | Only tenant A's key queues; tenant B's moves use another key and never wait; rate limits cap A (`backend/reliability/rate-limit.md`) |
| Bulk job over 80,000 products takes one advisory lock per product | Fails with `out of shared memory`; one lock on `(Ns, TenantId)` for the bulk job instead |
| Data at 100×: 5,000 lock requests/s spread over 10,000 tenants | Locks are in-memory and cost microseconds; contention exists only per key; `pg_locks` stays small because each lock lives for one short transaction |
| Twice / parallel: two transactions each need locks on tree X and tree Y | Both take them in sorted key order, so one waits instead of deadlocking |

## Example — Standard, Bun + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export const LockNs = { CategoryTree: 1001, SegmentRecalc: 1002, TenantExport: 1003, PriceSync: 1004, BalanceRebuild: 1005 } as const

const KeySql = (Ns: number, TenantId: string, Resource: string) =>
  sql`${Ns}::int, hashtext(${`${TenantId}:${Resource}`})`

export async function TryLock(Tx: TTx, Ns: number, TenantId: string, Resource: string) {
  const [Row] = await Tx.execute<{ Ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${KeySql(Ns, TenantId, Resource)}) AS "Ok"`)
  return Row?.Ok === true
}

export async function Lock(Tx: TTx, Ns: number, TenantId: string, Resource: string) {
  await Tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
  try {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(${KeySql(Ns, TenantId, Resource)})`)
  } catch (Err) {
    if (PgCode(Err) === "55P03") throw new AppError("OPERATION_IN_PROGRESS", 409)
    throw Err
  }
  await Tx.execute(sql`SET LOCAL lock_timeout TO DEFAULT`)
}

export const RecalcSegment = (TenantId: string, SegmentId: string) =>
  InTenant(TenantId, async (Tx) => {
    if (!(await TryLock(Tx, LockNs.SegmentRecalc, TenantId, SegmentId))) {
      Logger.info({ TenantId, SegmentId }, "segment recalc already running")
      return
    }
    await RebuildSegmentMembers(Tx, TenantId, SegmentId)
  })
```

`PgCode` is the kit's one SQLSTATE reader (other files copy this line or import it from here): Drizzle 0.44+ wraps driver errors, and under Bun SQL the code is on `cause.errno` while `cause.code` is `ERR_POSTGRES_SERVER_ERROR`, so it reads `cause.errno`, then `cause.code`, then `code`. Ran on PostgreSQL 16 + Bun: 10 parallel `RecalcSegment`-style calls ran the work once; a second `Lock` on a held key failed after 2 s with `55P03` → `409`. Resetting `lock_timeout` to the role's default after the lock keeps the 2 s limit from cancelling later row-lock waits in the same transaction; drop that line if the project wants the limit for the whole transaction. A `lock_timeout` error aborts the transaction, so nothing after it runs.

Other stacks: Laravel `DB::select('select pg_try_advisory_xact_lock(?, hashtext(?))', …)` inside `DB::transaction`; Rails `with_advisory_lock` gem with `transaction: true`.

## Verify

- [ ] `[M]` `grep -rn "pg_advisory_lock\|pg_advisory_unlock" src/` finds only the leader-election module.
- [ ] `[M]` Every advisory lock call comes before the query that decides (review of each call site).
- [ ] `[S]` Concurrency test: 10 parallel recompute calls run the work once.
- [ ] `[S]` A request blocked over 2 s returns `409 OPERATION_IN_PROGRESS`.
- [ ] `[A]` Killing the leader's connection makes another server lead within 10 s.

## Pitfalls

- **Session locks on a pooled connection** → locks leak to the next request or never release → `_xact_` forms.
- **`hashtext(ResourceId)` without namespace or tenant** → unrelated features and tenants block each other → two-part key with tenant.
- **Advisory lock instead of a unique constraint** → scripts and other paths bypass it → constraint for "only one".

## Related

`backend/data/concurrency.md` · `quality/performance/connection-pooling.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/queue-tables-skip-locked.md` · `devops/postgres-ops.md`
