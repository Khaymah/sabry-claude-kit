# Update-heavy tables and bloat

- **Situation:** a table that keeps growing on disk while its row count stays flat, `LastSeenAt` or `Status` updated on every request, queue, session or outbox tables with constant insert and delete, index-only scans that still read the heap, "autovacuum can't keep up", `VACUUM FULL` considered.
- **Skip when:** append-only tables with no updates or deletes (still check insert-triggered vacuum at Advanced). Postgres-wide autovacuum settings, wraparound and `pg_repack` install: `devops/postgres-ops.md`. Purging old data: `backend/data/data-retention.md`.
- **Decision:** write patterns are designed so autovacuum keeps up: often-updated small state lives in narrow tables away from wide rows, columns updated often are not indexed (updates stay HOT, `fillfactor` 85 on those tables), updates that change nothing are filtered out in `WHERE`, churn tables are purged in batches or by dropping partitions, no transaction stays open longer than a minute, and bloat is fixed online (`pg_repack`, `REINDEX CONCURRENTLY`), never with `VACUUM FULL` during business hours. Thresholds are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any table updated per request or by frequent jobs |
| Standard | Tables past ~1M rows, queue and outbox tables, measured bloat |
| Advanced | Tables past ~100M rows, replicas with `hot_standby_feedback`, append-only history |

## Rules

### Minimum — always, never cut

- No per-request update on a wide, heavily indexed row (`Users`, `Products`): activity timestamps go to a narrow table (`UserActivity`) and are written at most once per 5 minutes per user.
- Updates that would not change anything are skipped in SQL: `WHERE "Status" IS DISTINCT FROM $1`. An `UPDATE` that writes the same value still creates a dead row version.
- No transaction stays open across network calls or user think time; `idle_in_transaction_session_timeout` is set (`devops/postgres-ops.md`).
- Mass deletes run in batches of 1,000–5,000 by primary key, or the table is partitioned and old partitions are dropped.
- `VACUUM FULL` takes an `ACCESS EXCLUSIVE` lock for the whole rewrite: only in a planned window; online fixes are `pg_repack` (table) and `REINDEX INDEX CONCURRENTLY` (index).
- Endpoints that update state on demand ("mark as read") are conditional (`WHERE "ReadAt" IS NULL`), tenant-filtered and rate-limited, so a script can't turn them into a write storm.

### Standard — adds

- HOT updates: a column updated often is in no index and no index predicate; tables with frequent updates get `fillfactor = 85`; the HOT ratio (`n_tup_hot_upd / n_tup_upd`) is checked monthly.
- Per-table autovacuum on hot tables: `autovacuum_vacuum_scale_factor = 0.02`, `autovacuum_vacuum_cost_limit` raised if vacuum runs constantly.
- Queue, session and outbox tables keep short retention (pg-boss archive and delete settings, processed outbox rows deleted daily in batches).
- Alert on the oldest open transaction (`now() - xact_start`) above 10 minutes on the primary and on replicas with `hot_standby_feedback = on`.

### Advanced — adds

- Append-only tables: insert-triggered autovacuum (`autovacuum_vacuum_insert_scale_factor`, PG13+) keeps the visibility map fresh for index-only scans.
- `pgstattuple` for exact bloat on the largest tables before choosing `pg_repack`; free disk ≥ table + indexes size before it runs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Users` (30 columns, 8 indexes) gets `LastSeenAt` on every request at 200 req/s | Moved to `UserActivity(UserId, LastSeenAt)` with no index on `LastSeenAt`, throttled to once per 5 min per user: with ~600 active users ~2 narrow writes/s instead of 200 new versions/s of the wide row |
| Nightly sync sets `Status = 'Synced'` on 1M rows, 990k unchanged | `IS DISTINCT FROM` filter updates 10k rows; 990k dead tuples avoided |
| Report transaction open for 2 hours (primary, or replica with feedback) | Autovacuum can't remove rows newer than its snapshot anywhere; `statement_timeout` on the report role and the 10-minute alert catch it |
| Outbox with 5M inserts and deletes a day | Deleted in batches of 5,000 or daily partitions dropped; table size flat week over week |
| 40 GB table with 60% dead space | `pg_repack` online (needs a primary key and ~40 GB free); `VACUUM FULL` only in a maintenance window |
| `Orders."Status"` changes often and is in a partial index predicate | Those updates can't be HOT; accepted with `fillfactor` 85, or the index predicate redesigned; the HOT ratio is measured before and after |
| Script calls "mark notification read" 1,000 times/s on one row | Conditional update changes 0 rows after the first (no new row versions); rate limit per user; another tenant's notification id → `404` |
| Data at 100×: 500M-row append-only `Events` | Insert-triggered vacuum keeps index-only scans at `Heap Fetches: 0`; monthly partitions dropped by retention |
| Twice / parallel: two maintenance jobs start `pg_repack` on the same table | The job takes an advisory lock first; the second exits; `pg_repack` itself also refuses a concurrent run on one table |
| Disk at 70% when bloat must be fixed | `pg_repack` not started (needs table + indexes free); batch-delete or partition first, or add disk |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const UserActivity = pgTable("UserActivity", {
  UserId: uuid("UserId").primaryKey().references(() => Users.Id),
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  LastSeenAt: timestamp("LastSeenAt", { withTimezone: true }).notNull(),
})

const RecentlyTouched = new LRUCache<string, true>({ max: 50_000, ttl: 5 * 60_000 })

export async function TouchLastSeen(TenantId: string, UserId: string) {
  if (RecentlyTouched.has(UserId)) return
  RecentlyTouched.set(UserId, true)
  await db.insert(UserActivity).values({ UserId, TenantId, LastSeenAt: new Date() })
    .onConflictDoUpdate({
      target: UserActivity.UserId,
      set: { LastSeenAt: sql`now()` },
      setWhere: sql`${UserActivity.LastSeenAt} < now() - interval '5 minutes' AND ${UserActivity.TenantId} = ${TenantId}`,
    })
}

export async function MarkSynced(TenantId: string, Ids: string[]) {
  if (!Ids.length) return 0
  const Rows = await db.update(Products).set({ SyncStatus: "Synced" })
    .where(and(eq(Products.TenantId, TenantId), inArray(Products.Id, Ids), sql`${Products.SyncStatus} IS DISTINCT FROM 'Synced'`))
    .returning({ Id: Products.Id })
  return Rows.length
}
```

```sql
SELECT relname, n_live_tup, n_dead_tup, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / NULLIF(n_tup_upd, 0), 1) AS HotPct,
       pg_size_pretty(pg_total_relation_size(relid)) AS Size, last_autovacuum
FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 10;

SELECT pid, now() - xact_start AS Open, state, left(query, 80) AS Query
FROM pg_stat_activity WHERE xact_start < now() - interval '10 minutes';

ALTER TABLE "UserActivity" SET (fillfactor = 85);
ALTER TABLE "Orders" SET (fillfactor = 85, autovacuum_vacuum_scale_factor = 0.02);
```

The in-process LRU skips the database for 5 minutes per user per instance; `setWhere` keeps a second instance from rewriting a fresh row. `fillfactor` applies to pages written after the change; existing pages follow after `pg_repack`. `Ids` is capped at the edge (`z.array(z.string().uuid()).max(1000)`).

Other stacks: Laravel `$model->isDirty()` before `save()` and a separate activity table; Prisma `updateMany` with `NOT: { SyncStatus: "Synced" }`; Rails `update_columns` still writes, filter in `where`.

## Verify

- [ ] `[M]` `grep -rn "LastSeenAt\|LastActiveAt" src/` shows no per-request update on the users table.
- [ ] `[M]` Running `MarkSynced` twice on the same 1,000 ids: the second returns 0 and `n_tup_upd` does not grow.
- [ ] `[S]` The table-stats query above: no hot table with dead tuples over 20% of live, HOT ratio recorded for the top 5 updated tables.
- [ ] `[S]` The open-transaction query returns no rows during a normal day; the alert fires in a test with `BEGIN; SELECT pg_sleep(…)` on staging.
- [ ] `[S]` Table size of queue/outbox tables over 4 weeks is flat (chart or weekly `pg_total_relation_size`).
- [ ] `[A]` `EXPLAIN (ANALYZE, BUFFERS)` of an index-only query on `Events` shows `Heap Fetches` near 0.

## Pitfalls

- **Touching `UpdatedAt` on every read or no-op save** → a new row version and index entries each time → write only on real change.
- **Index on a column updated every minute** → no HOT updates, index bloat → drop the index or move the column.
- **`VACUUM FULL` to "clean up" at noon** → table locked for minutes → `pg_repack` online.

## Related

`devops/postgres-ops.md` · `backend/data/data-retention.md` · `quality/performance/hot-rows-contention.md` · `quality/performance/indexing-strategy.md` · `backend/reliability/background-jobs.md`
