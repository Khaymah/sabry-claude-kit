# Change data capture (CDC) from Postgres

- **Situation:** stream every insert, update and delete of some tables to a warehouse, search index or cache in near real time; Debezium, logical replication, PeerDB; "the replication slot filled the disk", "the warehouse missed updates", "deleted rows are still in the report".
- **Skip when:** a sync every few minutes is enough (`backend/reporting/read-replicas-warehouse.md`, incremental on `(UpdatedAt, Id)`); other services need business events (`architecture/events-side-effects.md`: the outbox is the contract, not CDC of internal tables); setting up replicas (`devops/postgres-ops.md`).
- **Decision:** CDC reads Postgres logical replication (`pgoutput`) through one managed connector (Debezium Server or the warehouse's own connector) on a named slot and an explicit publication with column lists; `max_slot_wal_keep_size` caps the WAL a stuck consumer can hold and slot lag is alerted; consumers apply changes idempotently by primary key with an LSN guard, handle snapshot, update, delete and truncate explicitly, and never assume unchanged large columns are present. Limits and names are defaults when the project has none; the WAL cap, the LSN-guarded idempotent apply and the excluded personal-data columns are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Not used: incremental sync is the Minimum answer |
| Standard | One consumer (warehouse or search) needs changes within a minute |
| Advanced | Several consumers through Kafka, transactional multi-table apply, failover slots |

## Rules

### Minimum — always, never cut

- Prefer the outbox for anything another service acts on; CDC is for copying tables into read models.
- `wal_level = logical` (needs a restart, planned); a dedicated role with `REPLICATION` and `SELECT` only on published tables.
- `CREATE PUBLICATION … FOR TABLE` lists tables explicitly, never `FOR ALL TABLES`; on PG15+ a column list leaves out personal data and secrets (`security/personal-data.md`). Before PG15 every column flows, so the consumer drops the non-allowed columns before storing or logging anything.
- `max_slot_wal_keep_size` is set within the disk budget (for example 20 GB): a consumer down for too long invalidates its slot (`wal_status = 'lost'`) instead of filling the disk; the documented recovery is a fresh slot and snapshot.
- Alert on slot lag `pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)` above 1 GB and on a slot inactive for 15 minutes (`devops/monitoring-logs.md`); a retired consumer's slot is dropped the same day.
- The apply is idempotent: upsert by primary key only when the event's LSN is newer than the stored `SourceLsn`; a delete turns the row into a tombstone (`DeletedAtSource = true`, its LSN stored) only when its LSN is newer, so a replayed older insert cannot bring it back. Tombstones are purged after 7 days, longer than any connector replay.
- Every operation has a handler: snapshot read (`r`), create (`c`), update (`u`), delete (`d`), truncate (`t`); an unknown op fails loudly.
- An update can omit unchanged TOASTed values (large text or jsonb): Debezium marks them with a placeholder (default `__debezium_unavailable_value`), and the consumer keeps the stored value for those columns.
- With the default replica identity, delete events carry only the primary key columns; destination rows are keyed by that key (a uuid `Id`), and every destination row stores `TenantId` from the insert or update it came from.

### Standard — adds

- Debezium Server runs on the VPS under systemd (`devops/process-manager-systemd.md`) with durable offsets, sinking to an HTTP endpoint or a Redis stream we consume; the ingest endpoint is private and authenticated.
- Initial load uses the connector's snapshot, then streams; a re-snapshot runbook exists for a lost slot, a failover or a truncate.
- Heartbeats (`heartbeat.interval.ms`, plus `heartbeat.action.query` writing to a small heartbeat table) keep the slot advancing when the captured tables are quiet but the rest of the database is busy.
- End-to-end lag = apply time − source commit time (`source.ts_ms`), alerted at 60 s.
- Schema changes: add columns first, consumers map columns explicitly, and a dropped or retyped column fails the consumer loudly (`backend/data/migrations.md`).
- A daily reconciliation compares row counts and money sums per tenant and day between source and destination.

### Advanced — adds

- Kafka between Debezium and several consumers, keyed by primary key so each key's changes stay ordered.
- PG17+ failover slots (`failover` on the slot, `sync_replication_slots` on the standby, `synchronized_standby_slots` on the primary; check the PG17 docs for the full setup) so a failover does not force a re-snapshot; before PG17, plan for one.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Consumer down 6 hours | WAL is retained; lag alert fires at 1 GB; the consumer resumes from its confirmed LSN with no gap |
| Consumer down long enough to pass `max_slot_wal_keep_size` | Slot `lost`; the disk did not fill; runbook: new slot, snapshot, LSN-guarded upserts make the overlap harmless |
| Primary fails over on PG16 | The logical slot is not on the new primary; the connector stops; re-create slot and snapshot |
| Connector restarts and re-sends the last 500 changes, including a create whose row was since deleted | Each change's LSN is not newer than `SourceLsn`; nothing changes, and the deleted row stays a tombstone |
| An update arrives whose large `Notes` column was not changed | The placeholder is detected; `Notes` keeps its stored value |
| `TRUNCATE "OrderLines"` on the source | `t` event: the batch stops with `CdcResnapshotRequired`; the runbook clears that table's copy and re-snapshots it; never ignored |
| `NationalId` column added to `Customers` | Not in the PG15+ column list, so it never leaves the database |
| A request to the ingest endpoint without the shared secret, or from outside the private network | `401`; nothing applied |
| Data at 100×: 3,000 row changes/s | Consumer applies batches of 1,000 in one `INSERT … ON CONFLICT` from `jsonb_to_recordset`; slot lag stays under 60 s; WAL volume measured before enabling |
| Twice / parallel: a second connector instance on the same slot | Postgres allows one active consumer per slot; the second fails with "replication slot … is active"; alert, never two writers |

## Example — Standard, Bun + Hono + Drizzle

```sql
ALTER SYSTEM SET max_slot_wal_keep_size = '20GB';
SELECT pg_reload_conf();
CREATE PUBLICATION "ReportingPub" FOR TABLE "Orders" ("Id", "TenantId", "BranchId", "Status", "Currency", "TotalMinor", "TaxMinor", "PaidAt", "UpdatedAt");
SELECT slot_name, active, wal_status, pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn) AS lag_bytes FROM pg_replication_slots;
```

```ts
type TChange = { Op: "r" | "c" | "u" | "d" | "t"; Lsn: string; Before: { Id: string } | null; After: TOrderRow | null }

export async function ApplyOrderChanges(Changes: TChange[]) {
  const Upserts = Changes.filter((C) => C.Op === "r" || C.Op === "c" || C.Op === "u").map((C) => ({ ...C.After!, SourceLsn: C.Lsn }))
  const Deletes = Changes.filter((C) => C.Op === "d").map((C) => ({ Id: C.Before!.Id, SourceLsn: C.Lsn }))
  if (Changes.some((C) => !["r", "c", "u", "d"].includes(C.Op))) throw new CdcResnapshotRequired("Orders")
  await Warehouse.transaction(async (Tx) => {
    if (Upserts.length) await Tx.execute(sql`
      INSERT INTO "OrdersCopy" ("Id", "TenantId", "BranchId", "Status", "Currency", "TotalMinor", "TaxMinor", "PaidAt", "SourceLsn")
      SELECT * FROM (SELECT DISTINCT ON ("Id") * FROM jsonb_to_recordset(${JSON.stringify(Upserts)}::jsonb)
        AS R("Id" uuid, "TenantId" uuid, "BranchId" uuid, "Status" text, "Currency" text, "TotalMinor" bigint, "TaxMinor" bigint, "PaidAt" timestamptz, "SourceLsn" bigint)
        ORDER BY "Id", "SourceLsn" DESC) U
      ON CONFLICT ("Id") DO UPDATE SET "TenantId" = EXCLUDED."TenantId", "BranchId" = EXCLUDED."BranchId", "Status" = EXCLUDED."Status",
        "Currency" = EXCLUDED."Currency", "TotalMinor" = EXCLUDED."TotalMinor", "TaxMinor" = EXCLUDED."TaxMinor", "PaidAt" = EXCLUDED."PaidAt",
        "SourceLsn" = EXCLUDED."SourceLsn", "DeletedAtSource" = false
      WHERE "OrdersCopy"."SourceLsn" < EXCLUDED."SourceLsn"`)
    if (Deletes.length) await Tx.execute(sql`
      UPDATE "OrdersCopy" C SET "DeletedAtSource" = true, "SourceLsn" = D."SourceLsn"
      FROM (SELECT "Id", max("SourceLsn") AS "SourceLsn" FROM jsonb_to_recordset(${JSON.stringify(Deletes)}::jsonb) AS X("Id" uuid, "SourceLsn" bigint) GROUP BY "Id") D
      WHERE C."Id" = D."Id" AND C."SourceLsn" < D."SourceLsn"`)
  })
}
```

The HTTP handler that receives Debezium's events checks the shared secret, maps `op`, `source.lsn`, `before` and `after` into `TChange`, and replaces placeholder values by omitting those columns from the upsert (a separate statement per column set, or `COALESCE` with the stored value). Upserts and deletes in one batch are applied in LSN order when a key appears in both; the example assumes the batch was split at such a key. A delete is a tombstone, so a connector that re-sends the create after the delete leaves the row deleted (checked on PG16: create 100, delete 200, create 100 again → still deleted at 200). Every report on `OrdersCopy` filters by `TenantId` and `DeletedAtSource = false`. Debezium option names (`unavailable.value.placeholder`, heartbeats, `source.lsn`) are from its Postgres connector docs: check them against your deployed version.

Other stacks: PeerDB or the warehouse's managed Postgres connector (BigQuery Datastream, Snowflake) replace Debezium with the same slot, publication and lag rules.

## Verify

- [ ] `[M]` `SHOW max_slot_wal_keep_size` is not `-1`; the slot-lag alert fires in a test with the consumer stopped.
- [ ] `[M]` Replaying the last 1,000 changes leaves the destination unchanged.
- [ ] `[M]` The publication does not include any personal-data column (`pg_publication_tables.attnames`, PG15+).
- [ ] `[S]` A `TRUNCATE` on a test table triggers the re-snapshot path.
- [ ] `[S]` Daily reconciliation counts match for every tenant.
- [ ] `[A]` A planned failover on PG17 keeps streaming without a snapshot.

## Pitfalls

- **No WAL cap on the slot** → an abandoned consumer fills `pg_wal` and stops the primary → `max_slot_wal_keep_size` and lag alerts.
- **Apply without an LSN guard** → a re-sent old change overwrites a newer one → compare `SourceLsn`.
- **Treating the placeholder as data** → large columns overwritten with `__debezium_unavailable_value` → keep stored values.
- **CDC of internal tables as the integration contract** → every schema change breaks consumers → outbox events.

## Related

`backend/reporting/read-replicas-warehouse.md` · `architecture/events-side-effects.md` · `devops/postgres-ops.md` · `devops/monitoring-logs.md` · `backend/data/migrations.md` · `security/personal-data.md`
