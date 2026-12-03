# ETL pipelines from outside systems

- **Situation:** pull data every night or every hour from another system into our reporting tables: a POS, an ERP, a marketplace seller API (Amazon, Noon, Jumia), Shopify orders, Google Sheets, a partner's SFTP export; "the nightly sync duplicated rows", "the sync missed orders", "the sync stopped and nobody noticed", transforming before reports.
- **Skip when:** users upload files themselves (`backend/files/idempotent-imports.md`); copying our own database to a warehouse (`backend/reporting/read-replicas-warehouse.md`); streaming our own changes (`backend/reporting/change-data-capture.md`).
- **Decision:** each pipeline is extract → stage → load: pages are fetched from the source outside any database transaction and appended to `StagingRows` under a `RunId` with the raw payload; loading is set-based SQL per chunk that validates, maps and upserts by the source's natural key `(TenantId, ConnectionId, SourceId)`, applying a row only when its source version is newer; the watermark advances only after its load commits and always re-reads an overlap, so any run can be retried or replayed without duplicates or lost updates. Windows, thresholds and codes are defaults when the project has none; the natural-key upsert, the tenant taken from the connection and no network inside a transaction are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One source, one entity, a nightly job |
| Standard | Several connections per tenant, incremental watermarks, backfills, error rows, quality checks |
| Advanced | Many sources with dependencies, replay by run, an orchestrator |

## Rules

### Minimum — always, never cut

- Target rows carry `ConnectionId`, `SourceId`, `SourceUpdatedAt`, `PayloadHash`, `LoadedRunId`; unique `(TenantId, ConnectionId, SourceId)`. Loads upsert; insert-only loads are forbidden.
- Version guard: an existing row changes only when the incoming `SourceUpdatedAt` is newer, or equal with a different `PayloadHash`; an older page never overwrites newer data.
- No network call inside a database transaction: extract writes staging rows in short transactions; load reads only staging (`backend/reliability/outbound-calls.md`).
- `TenantId` comes from the connection row, never from the payload.
- Source credentials are stored encrypted (`security/encryption-at-rest-key-rotation.md`) and never appear in staging payloads, logs or error messages.
- Money from the source is converted once to minor units with the currency exponent; more decimals than allowed is a row error, never rounded (`backend/data/money.md`). Source times without a zone are read in the connection's declared zone and stored in UTC.
- Rows that fail mapping keep their raw payload and an `Error` in staging; the run ends `PartiallyLoaded` with counts. Nothing is dropped silently.
- Deletions are applied only from source tombstones or a full key reconciliation (all source ids listed, missing ones marked `DeletedAtSource`); a missing row in one page never deletes anything.

### Standard — adds

- `PipelineRuns (Id, TenantId, ConnectionId, Entity, Kind, Status, WindowFrom, WindowTo, Extracted, Loaded, Failed, Stale, StartedAt, FinishedAt, Error)`; one running per `(ConnectionId, Entity)` through a partial unique index `WHERE "Status" IN ('Extracting','Loading')`.
- `PipelineState (TenantId, ConnectionId, Entity, Watermark, Cursor)`: incremental runs start at `Watermark − Overlap` (default 10 minutes), because source timestamps are not commit-ordered; the watermark moves only after the last chunk has committed, and only forward.
- A run whose failed rows exceed 5% (default) ends `Failed` and does not move the watermark; below it, failed rows stay in staging for replay after the mapping is fixed.
- Backfills are their own `Kind`, over explicit date windows of one day, oldest first, and never move the incremental watermark.
- Source rate limits are respected: `429` and `Retry-After` honoured, a per-connection concurrency of 1, a global cap below the provider's limit.
- `401`/`403` from the source pauses the connection (`AuthFailed`) and notifies the tenant admin; no retry storm on revoked credentials.
- Data-quality checks run after every load (`backend/reporting/data-quality-checks.md`); staging rows are kept 30 days.

### Advanced — adds

- Replay a run from its staged payloads after a mapping fix, without calling the source.
- An orchestrator (Dagster, Airflow) only when pipelines have real dependency graphs; otherwise queue jobs (`backend/reliability/background-jobs.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Source API times out on page 37 of 80 | The extract retries from the stored cursor; pages 1–36 stay staged; the load upserts, so nothing doubles |
| An order changes in the source between page 10 and page 50 | It arrives twice; the version guard keeps the newer one |
| A record with `SourceUpdatedAt` older than the stored row | Ignored and counted as `Stale` |
| Cron and a manual "sync now" start together | The partial unique index lets one run start; the other gets `409 PIPELINE_RUNNING` |
| Source amount `"150.5"` EGP, `"150.555"` EGP | `15050` minor units; the second is a row error kept in staging |
| Source time `"2026-07-01 10:00"` with no zone, connection zone `Africa/Cairo` | Stored as `2026-07-01T07:00:00Z` (Cairo is +3 in July) |
| Order deleted in the source | Not in incremental pages; the weekly key reconciliation marks it `DeletedAtSource`; reports exclude it |
| Payload claims another tenant or the API is called with another tenant's `ConnectionId` | The payload tenant is ignored; the connection lookup is tenant-filtered → `404 CONNECTION_NOT_FOUND` |
| A required mapped field missing in 8% of rows after a source update | Run `Failed`, watermark unchanged, admin alerted; replay after the mapping fix |
| Data at 100×: 2M-row initial backfill | Day windows, 5,000-row set-based upserts from `jsonb_to_recordset`, unique index on the natural key; memory flat |
| Twice / parallel: the same run's load chunk retried after a crash | Upsert with the version guard makes the second apply a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function LoadChunk(TenantId: string, ConnectionId: string, RunId: string, Rows: TMappedOrder[]) {
  await db.transaction(async (Tx) => {
    const Result = await Tx.execute<{ SourceId: string }>(sql`
      INSERT INTO "ExternalOrders" ("TenantId", "ConnectionId", "SourceId", "Number", "Currency", "TotalMinor", "PlacedAt", "SourceUpdatedAt", "PayloadHash", "LoadedRunId")
      SELECT ${TenantId}::uuid, ${ConnectionId}::uuid, R."SourceId", R."Number", R."Currency", R."TotalMinor", R."PlacedAt", R."SourceUpdatedAt", R."PayloadHash", ${RunId}::uuid
      FROM (SELECT DISTINCT ON ("SourceId") * FROM jsonb_to_recordset(${JSON.stringify(Rows)}::jsonb)
        AS X("SourceId" text, "Number" text, "Currency" text, "TotalMinor" bigint, "PlacedAt" timestamptz, "SourceUpdatedAt" timestamptz, "PayloadHash" text)
        ORDER BY "SourceId", "SourceUpdatedAt" DESC) R
      ON CONFLICT ("TenantId", "ConnectionId", "SourceId") DO UPDATE SET
        "Number" = EXCLUDED."Number", "Currency" = EXCLUDED."Currency", "TotalMinor" = EXCLUDED."TotalMinor", "PlacedAt" = EXCLUDED."PlacedAt",
        "SourceUpdatedAt" = EXCLUDED."SourceUpdatedAt", "PayloadHash" = EXCLUDED."PayloadHash", "LoadedRunId" = EXCLUDED."LoadedRunId"
      WHERE "ExternalOrders"."SourceUpdatedAt" < EXCLUDED."SourceUpdatedAt"
         OR ("ExternalOrders"."SourceUpdatedAt" = EXCLUDED."SourceUpdatedAt" AND "ExternalOrders"."PayloadHash" <> EXCLUDED."PayloadHash")
      RETURNING "SourceId"`)
    await Tx.update(PipelineRuns).set({ Loaded: sql`${PipelineRuns.Loaded} + ${Result.length}`, Stale: sql`${PipelineRuns.Stale} + ${Rows.length - Result.length}` })
      .where(and(eq(PipelineRuns.TenantId, TenantId), eq(PipelineRuns.Id, RunId)))
  })
}

export async function FinishIncremental(TenantId: string, ConnectionId: string, Entity: string, RunId: string, NewWatermark: Date) {
  await db.transaction(async (Tx) => {
    await Tx.update(PipelineState).set({ Watermark: NewWatermark })
      .where(and(eq(PipelineState.TenantId, TenantId), eq(PipelineState.ConnectionId, ConnectionId), eq(PipelineState.Entity, Entity), or(isNull(PipelineState.Watermark), lt(PipelineState.Watermark, NewWatermark))))
    await Tx.update(PipelineRuns).set({ Status: "Loaded", FinishedAt: new Date() }).where(and(eq(PipelineRuns.TenantId, TenantId), eq(PipelineRuns.Id, RunId)))
  })
}
```

`Rows` are already mapped and validated from staging (amounts through `ToMinor` and sent as strings, since `JSON.stringify` throws on `bigint`; times through the connection zone); the rows that failed mapping stay in staging with their error. `DISTINCT ON` keeps the newest version when one chunk holds the same source id twice, which `ON CONFLICT DO UPDATE` would otherwise reject ("cannot affect row a second time"). The conditional `DO UPDATE … WHERE` returns no row for a stale or unchanged record, so `Stale` counts them. `NewWatermark` is the largest `SourceUpdatedAt` loaded in the run; the next run starts at it minus the overlap. A crash between the last chunk and `FinishIncremental` only repeats the window, which the guarded upsert absorbs. Upsert and version guard checked on PG16.

Other stacks: Airbyte or Meltano for standard connectors, loading into staging tables that the same upsert consumes; dbt for the transform step in a warehouse.

## Verify

- [ ] `[M]` Running the same window twice leaves the target row count unchanged.
- [ ] `[M]` An older version of a record loaded after a newer one does not change the row.
- [ ] `[M]` `grep` shows no `fetch` or SDK call inside `db.transaction` in pipeline code.
- [ ] `[S]` A run with 8% mapping errors leaves the watermark where it was.
- [ ] `[S]` Revoked credentials pause the connection after one attempt.
- [ ] `[A]` Replaying a run from staging gives the same target rows as the original load.

## Pitfalls

- **Watermark = max `UpdatedAt` with no overlap** → records committed late are skipped forever → overlap re-read.
- **Insert-only loads** → duplicates on every retry → natural-key upsert.
- **Fetching inside the load transaction** → locks held for minutes, pool exhausted → stage first.
- **Deleting rows missing from a page** → data loss on a short page → tombstones or full key reconciliation.

## Related

`backend/files/idempotent-imports.md` · `backend/reporting/read-replicas-warehouse.md` · `backend/reporting/data-quality-checks.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/background-jobs.md` · `backend/data/money.md`
