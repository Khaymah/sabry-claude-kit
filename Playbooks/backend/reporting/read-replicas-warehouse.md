# Read replicas and a reporting warehouse

- **Situation:** heavy reports slowing the app, "move reports to a replica", reporting database, data warehouse, BigQuery or ClickHouse, syncing data for BI tools (Metabase, Power BI), "the report doesn't show the order I just made", replica lag.
- **Skip when:** reports are fast on the primary with indexes and summary tables (`backend/reporting/dashboards-kpis.md`); add a replica only after measuring load from reports. Setting up streaming replication itself: `devops/postgres-ops.md`.
- **Decision:** heavy reports and exports read from a streaming Postgres replica through an explicit `ReportDb` client, and every response states `AsOf` from the replica's replay time; anything that decides a write or must show the user's own fresh write reads the primary. A separate warehouse is added only for cross-tenant or event analytics at volume, fed by an idempotent incremental sync on `(UpdatedAt, Id)` with an overlap window, tombstones for deletes, and integer money.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Reports on the primary with a separate read-only role, `statement_timeout` and summary tables |
| Standard | Measured report load: one streaming replica, explicit routing, lag shown and alerted |
| Advanced | Warehouse or BI on synced data, CDC, cross-tenant analytics, reconciliation |

## Rules

### Minimum — always, never cut

- Routing is explicit per call (`ReportDb` vs `db`), never automatic by SQL verb; writes and reads that decide a write (stock, balance, permission after a change, idempotency checks) always use the primary.
- Tenant and scope filters apply on the replica and in the warehouse exactly as on the primary; RLS settings are set per transaction on the replica connection too (`backend/data/multi-tenancy.md`).
- Reporting connections use a read-only role with `statement_timeout` (default 60 s for reports, longer only for export jobs) and their own pool.
- Report responses carry `AsOf`: `now()` on the primary and on a replica that has replayed everything it received; `pg_last_xact_replay_timestamp()` on a replica that is behind.

### Standard — adds

- Read-your-writes: after a user's write, that user's next reads go to the primary for a short window (default 30 s, stored in the session) or the screen shows `AsOf` with a refresh. The Advanced refinement is the session `LastWriteLsn` token of `backend/data/read-your-writes.md`: the replica serves the user once it has replayed that LSN, instead of a fixed window.
- Lag is `now() - pg_last_xact_replay_timestamp()` only while `pg_last_wal_receive_lsn() <> pg_last_wal_replay_lsn()`, else 0, so a quiet primary is not reported as lag. Alert at 60 s (default); when lag exceeds 5 min, heavy reports and exports wait or show a stale banner, and are never redirected wholesale to the primary.
- Long replica queries: `hot_standby_feedback = on` to avoid "canceling statement due to conflict with recovery", with primary bloat monitored; a cancelled report retries once.
- Replica down → report endpoints answer `503` with `Retry-After`, or fall back to the primary only for queries under a cost budget.
- Warehouse sync job: watermark `(UpdatedAt, Id)`, re-reads an overlap window (default 5 min) because commit order differs from `UpdatedAt` order, upserts by `Id`, advances the watermark only after the load commits.
- Every synced table has `UpdatedAt` maintained on every write (trigger or a shared helper); hard deletes write a `Tombstones (Table, RowId, DeletedAt)` row, soft deletes sync as rows.
- Money goes to the warehouse as `Int64` / `Decimal(38,0)` minor units with the currency; timestamps in UTC; never `Float64`.
- The warehouse receives only the columns reports need; personal data erasure propagates within the same deadline (`backend/data/data-retention.md`, `security/personal-data.md`).
- Schema changes: the sync maps columns explicitly; a dropped or retyped source column fails the sync loudly instead of loading nulls (`backend/data/migrations.md`).

### Advanced — adds

- CDC from logical replication (Debezium, PeerDB) for near-real-time sync; replication slots monitored so they don't fill the disk.
- Daily reconciliation per tenant per day: row counts and money sums, primary vs warehouse; alert on any difference.
- Warehouse tables partitioned by day, `TenantId` on every table, row-access policies per tenant for BI users.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User creates an order and opens the orders report at once | Read from the primary within the read-your-writes window; the order is there |
| Replica lag 10 minutes during a big migration | Reports show "data as of 10:32"; exports wait; lag alert fired |
| Replica down | Report endpoints `503` with `Retry-After`, or cheap queries on the primary; checkout unaffected |
| Long export cancelled by a recovery conflict | Retried once; `hot_standby_feedback` prevents repeats |
| Two updates to one row in the same millisecond | Watermark on `(UpdatedAt, Id)` with the overlap re-read; the warehouse ends with the latest version |
| A transaction commits late with an `UpdatedAt` older than the watermark | Caught by the overlap window; upsert by `Id` makes the re-read harmless |
| Row hard-deleted on the primary | Tombstone synced; warehouse row removed; counts match |
| Customer erasure request | Warehouse rows anonymised by the same job, within the same deadline |
| Column `Phone` dropped in a migration | Sync fails with a mapping error and alerts; no silent nulls |
| Old rows: tables without `UpdatedAt` | Column added with a backfill, then an initial full load before incremental sync starts |
| Data at 100×: 500M rows | Incremental sync only, 10,000-row batches through an index on `(UpdatedAt, Id)` on each synced table; never a nightly full reload; warehouse queries prune by date partition |
| BI user or tenant report on the replica asks for another tenant's rows | Same tenant filter and RLS as the primary; warehouse row-access policy per tenant returns nothing; a foreign report id → `404` |
| Twice / parallel: two sync runs overlap | An advisory lock per table (pg-boss `singletonKey` only dedupes on a queue with policy `singleton` or `stately`); upserts by `Id` make a replayed batch a no-op |

## Example — Standard, Bun + Drizzle

```ts
export const db = drizzle(postgres(Bun.env.DATABASE_URL!, { max: 20 }))
export const ReportDb = drizzle(postgres(Bun.env.REPORT_DATABASE_URL!, { max: 5, connection: { statement_timeout: 60_000 } }))

export async function ReplicaAsOf() {
  const [Row] = await ReportDb.execute<{ AsOf: Date | null }>(sql`
    SELECT CASE WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN now() ELSE pg_last_xact_replay_timestamp() END AS "AsOf"`)
  return Row?.AsOf ?? new Date()
}

export const ReadDbFor = (Session: TSession, Now: Date) =>
  Session.LastWriteAt && Now.getTime() - Session.LastWriteAt.getTime() < 30_000 ? db : ReportDb

export async function SyncOrders() {
  const Saved = await LoadWatermark("Orders")
  let After = { At: new Date(Saved.UpdatedAt.getTime() - 5 * 60_000).toISOString(), Id: "00000000-0000-0000-0000-000000000000" }
  for (;;) {
    const Rows = await ReportDb.select({ ...OrderSyncColumns, CursorAt: sql<string>`${Orders.UpdatedAt}::text` }).from(Orders)
      .where(sql`(${Orders.UpdatedAt}, ${Orders.Id}) > (${After.At}::timestamptz, ${After.Id})`)
      .orderBy(Orders.UpdatedAt, Orders.Id)
      .limit(10_000)
    if (!Rows.length) return
    await Warehouse.UpsertOrders(Rows)
    const Last = Rows[Rows.length - 1]
    After = { At: Last.CursorAt, Id: Last.Id }
    await SaveWatermark("Orders", { UpdatedAt: Last.UpdatedAt, Id: Last.Id })
  }
}
```

The LSN functions and `pg_last_xact_replay_timestamp()` return `null` on the primary, hence the fallback; a caught-up replica on a quiet primary reports `now()`, not the time of the last write. The page cursor keeps `UpdatedAt` as Postgres text (a JS `Date` cannot be bound in a raw `sql` template and drops microseconds); the overlap is applied once per run, then batches page on the exact `(UpdatedAt, Id)`. The sync reads the replica, so the overlap must exceed the replica lag: the job skips its run while lag is above the overlap.

Other stacks: Laravel `read`/`write` connections with `sticky => true` (read-your-writes); Prisma `readReplicas` extension with `$primary()` for the exceptions.

## Verify

- [ ] `[M]` `grep -rn "ReportDb" Src/` shows no `insert`, `update` or `delete`, and no stock, balance or permission check.
- [ ] `[M]` Report responses include `AsOf`.
- [ ] `[S]` A test with simulated lag: a just-created order appears in the user's report via the primary window.
- [ ] `[S]` The lag alert fires at 60 s in staging.
- [ ] `[A]` Reconciliation: per tenant per day, counts and sums match between primary and warehouse.

## Pitfalls

- **Routing all `SELECT`s to the replica** → "I just saved it and it's gone", oversold stock → explicit `ReportDb` for reports only.
- **Watermark on `UpdatedAt` alone with `>`** → rows with equal timestamps or late commits skipped → `(UpdatedAt, Id)` plus overlap.
- **Hard deletes without tombstones** → warehouse totals higher than the app → tombstones or soft delete.
- **Money as floats in the warehouse** → totals off by cents → integer minor units.

## Related

`devops/postgres-ops.md` · `quality/performance/query-performance.md` · `backend/data/multi-tenancy.md` · `backend/data/data-retention.md` · `backend/data/migrations.md` · `backend/reporting/large-exports.md`
