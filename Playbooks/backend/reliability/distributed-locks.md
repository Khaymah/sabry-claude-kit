# Distributed locks

- **Situation:** "only one sync per integration at a time", two servers must not run the same thing at once, a "Sync now" button pressed twice, a lock that stayed held after a crash, Redis `SETNX` locks, advisory locks through PgBouncer, a process that paused and woke up still thinking it held the lock.
- **Skip when:** the rule fits an atomic conditional `UPDATE … RETURNING` or a unique index (`backend/data/concurrency.md`): that is always better than a lock. One schedule that must not overlap: a queue with a policy (`backend/workflows/scheduled-jobs.md`). One long-lived process for the whole cluster: `backend/reliability/single-runner-leader.md`. Advisory-lock keys, namespaces and helpers: `backend/data/advisory-locks.md` (this file adds leases).
- **Decision:** work that fits in one short database transaction takes a transaction-scoped advisory lock with `TryLock(Tx, LockNs.<Name>, TenantId, Resource)` from `backend/data/advisory-locks.md`; work that spans network calls or minutes takes a `Leases` row with an expiry computed from the database clock and an increasing `Token`, renews it while it runs, and re-checks the token with `FOR SHARE` in the same transaction as every write it protects; busy is `409 OPERATION_IN_PROGRESS`. Names and lifetimes are defaults when the project has none; the project's existing lock helper wins. Tenant-scoped lock names built from server-loaded ids, and the token check before protected writes, are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One server, short critical sections: transaction-scoped advisory locks |
| Standard | Several instances or long work with provider calls: `Leases` with renewal and token checks |
| Advanced | Many locks per second or locks shared with non-Postgres systems: Redis locks with tokens, metrics on contention and lost leases |

## Rules

### Minimum — always, never cut

- Prefer no lock: a conditional update, a unique index or `SELECT … FOR UPDATE` on the row itself decides most races.
- Advisory locks are transaction-scoped (`pg_try_advisory_xact_lock`); never the session form (`pg_advisory_lock`) on a pooled connection: it stays held on a connection another request reuses, and through PgBouncer in transaction mode it lands on a random server connection.
- The key is the two-part key of `backend/data/advisory-locks.md` (a `LockNs` number plus `hashtext('<TenantId>:<Resource>')`); `<Resource>` is ids the server loaded through the tenant filter, never a raw client string.
- No network call, sleep or provider request while a transaction holds an advisory lock: the transaction and its connection stay open for the whole wait.
- `try` form by default: a busy lock answers at once (`409 OPERATION_IN_PROGRESS` for a user action, a log line and exit for a job); a blocking lock in a request runs under `SET LOCAL lock_timeout = '2s'`.

### Standard — adds

- `Leases(TenantId, Name, Owner, Token, ExpiresAt)`, primary key `(TenantId, Name)`; platform-wide leases use a fixed `PlatformTenantId` (the all-zero uuid), not `NULL`.
- Acquire is one `INSERT … ON CONFLICT DO UPDATE … WHERE "ExpiresAt" < now() RETURNING "Token"`: the token increases on every new holder; no row back means busy.
- Expiry and renewal use the database's `now()`, never the app clock (`backend/reliability/clock-skew.md`). Default lifetime 30 s, renewed every 10 s; a failed renewal stops the work at the next step.
- Every write the lease protects runs in a transaction whose first statement is `SELECT 1 FROM "Leases" WHERE … AND "Token" = $t AND "ExpiresAt" > now() FOR SHARE`; no row → `LEASE_LOST`, roll back. A new holder's acquire waits for that transaction, so an old holder can never write after losing the lease.
- External calls made under a lease carry an idempotency key derived from the work item, not from the token, so a takeover repeats them harmlessly.
- Release sets `"ExpiresAt" = now()` for the matching `Owner` and `Token`; never `DELETE` the row, or the next token restarts at 1 and older holders pass the check.

### Advanced — adds

- Redis locks (`SET key token NX PX 30000`, release by a Lua compare-and-delete) only when Redis already exists and Postgres round trips are measured too slow; they carry no fencing, so protected writes still check a token in Postgres.
- Metrics: busy-lock rate, lease takeovers, renewals that failed; alert on takeovers (they mean a holder froze or died).

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Sync now" pressed twice, or two instances start the same sync | One `AcquireLease` gets a token; the other gets no row and answers `409 OPERATION_IN_PROGRESS` (job: logs and exits) |
| Holder's VM pauses 60 s with a 30 s lease; another worker takes token 8; the old one wakes with token 7 | Its next protected write finds no lease row with token 7, throws `LEASE_LOST` and rolls back; nothing it computed is written |
| Process crashes while holding a lease | No release runs; the lease expires after 30 s and the next acquire takes over with a higher token |
| Process crashes inside a transaction holding an advisory lock | The connection closes, the transaction rolls back, the lock is gone at once |
| Session advisory lock taken through PgBouncer transaction pooling | Never done: the lock sits on an arbitrary server connection and is released by nobody; use the xact form or a lease |
| App server clock 4 minutes ahead | No effect: expiry is compared with the database's `now()` on both acquire and renew |
| Attacker: `POST /integrations/<another tenant's Id>/sync` | The integration is loaded through the tenant filter first → `404 INTEGRATION_NOT_FOUND`; no lock is ever named after a foreign id |
| Lock name built from a 10,000-character query parameter | Never: names are built from validated ids (uuid) and constants; the parameter fails validation with `400 VALIDATION_FAILED` |
| One transaction takes 20,000 advisory locks (one per order) | Fails with `out of shared memory` (locks share the lock table); lock the rows with `FOR UPDATE` in id order, or take one coarse lock |
| Data at 100×: 10,000 tenants each running an hourly sync under a lease | 10,000 lease rows, every acquire, renew and check is a primary-key statement; renewals every 10 s ≈ 1,000 tiny updates/s at peak, so lifetimes grow to 60 s with renewal every 20 s if that load matters |
| Twice / parallel: two acquires for an expired lease in the same millisecond | The second waits on the first's row lock, re-checks `"ExpiresAt" < now()` against the new row, updates nothing and returns no token (three parallel acquires on PG16: one token) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Leases = pgTable("Leases", {
  TenantId: uuid("TenantId").notNull(),
  Name: text("Name").notNull(),
  Owner: text("Owner").notNull(),
  Token: bigint("Token", { mode: "number" }).notNull(),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }).notNull(),
}, (T) => [primaryKey({ columns: [T.TenantId, T.Name] })])

export async function AcquireLease(TenantId: string, Name: string, Owner: string, Seconds = 30) {
  const Rows = await db.execute<{ Token: string }>(sql`
    INSERT INTO "Leases" ("TenantId", "Name", "Owner", "Token", "ExpiresAt")
    VALUES (${TenantId}, ${Name}, ${Owner}, 1, now() + make_interval(secs => ${Seconds}))
    ON CONFLICT ("TenantId", "Name") DO UPDATE
      SET "Owner" = EXCLUDED."Owner", "Token" = "Leases"."Token" + 1, "ExpiresAt" = EXCLUDED."ExpiresAt"
      WHERE "Leases"."ExpiresAt" < now()
    RETURNING "Token"`)
  return Rows[0] ? { TenantId, Name, Owner, Token: Number(Rows[0].Token) } : null
}

export async function RenewLease(L: TLease, Seconds = 30) {
  const Rows = await db.execute(sql`
    UPDATE "Leases" SET "ExpiresAt" = now() + make_interval(secs => ${Seconds})
    WHERE "TenantId" = ${L.TenantId} AND "Name" = ${L.Name} AND "Owner" = ${L.Owner} AND "Token" = ${L.Token} AND "ExpiresAt" > now()
    RETURNING 1`)
  return Rows.length > 0
}

export async function AssertLease(Tx: TTx, L: TLease) {
  const Rows = await Tx.execute(sql`
    SELECT 1 FROM "Leases"
    WHERE "TenantId" = ${L.TenantId} AND "Name" = ${L.Name} AND "Token" = ${L.Token} AND "ExpiresAt" > now()
    FOR SHARE`)
  if (!Rows.length) throw new AppError("LEASE_LOST", 409)
}

export const ReleaseLease = (L: TLease) => db.execute(sql`
  UPDATE "Leases" SET "ExpiresAt" = now()
  WHERE "TenantId" = ${L.TenantId} AND "Name" = ${L.Name} AND "Owner" = ${L.Owner} AND "Token" = ${L.Token}`)
```

A sync acquires `Sync:<IntegrationId>`, renews from a timer every 10 s, and wraps each page of results in `db.transaction(async (Tx) => { await AssertLease(Tx, L); … })`. `Owner` is `<hostname>:<pid>:<random>` for logs only; the token is what the check trusts. Run on PG16: an acquire for an expired lease waited for the old holder's `FOR SHARE` transaction to commit, then took the next token.

Other stacks: Laravel `Cache::lock()` (owner token, release only by the owner) plus a token check before writes; Python `pg_try_advisory_xact_lock` the same way.

## Verify

- [ ] `[M]` `grep -rn "pg_advisory_lock\|pg_try_advisory_lock(" src/` finds no session-level lock on the shared pool.
- [ ] `[M]` Two parallel "Sync now" calls: one runs, one gets `409`.
- [ ] `[S]` Test: acquire, let the lease expire, acquire again from a second owner, then call `AssertLease` with the first token → `LEASE_LOST`, nothing written.
- [ ] `[S]` Killing the holder mid-run: another instance takes over within one lifetime and the token is higher.
- [ ] `[A]` Lease takeovers appear on the dashboard with an alert.

## Pitfalls

- **`SETNX` with a fixed value and `DEL` on release** → a slow holder deletes the next holder's lock → owner token and compare-and-delete.
- **Lock expiry from `Date.now()` on each server** → two holders when clocks differ → database `now()`.
- **Deleting the lease row on release** → token restarts at 1, stale holders pass the check → expire it, keep the row.
- **Holding an advisory lock across an HTTP call** → an open transaction per call, pool exhausted under load → lease outside the transaction.

## Related

`backend/data/concurrency.md` · `backend/data/advisory-locks.md` · `backend/reliability/single-runner-leader.md` · `backend/reliability/clock-skew.md` · `backend/reliability/idempotency.md` · `quality/performance/connection-pooling.md`
