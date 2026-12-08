# Database sizing

- **Situation:** "how big will the database be in a year", "do we need a bigger VPS or more disk", choosing the disk and RAM for a new client, the database doubled in a month, queries got slower as data grew, a table that is mostly indexes, a tenant using far more storage than others, estimating storage for a quote.
- **Skip when:** Postgres memory settings for a given RAM (`devops/postgres-ops.md` owns `shared_buffers`, `work_mem`, connections); a disk that is already full (`devops/disk-full-runbook.md`); removing old data (`backend/data/data-retention.md`, `backend/data/archiving-cold-data.md`); file uploads, which live in object storage, not in the database (`backend/files/uploads.md`).
- **Decision:** size from measurements, not guesses: record database, table and index sizes daily, estimate new tables as rows × measured average row size × 2 for indexes and bloat, keep the disk under 70% used including WAL, backups in flight and room to rebuild the largest table, and keep the hot working set (recent rows plus the indexes the hot queries use) inside RAM, proven by a buffer cache hit ratio of at least 99% on the OLTP database. The 70% and 99% thresholds and the ×2 factor are defaults when the project has none; column size caps and per-tenant quotas are absolute where tenants can write free data.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any production database: sizes checked monthly, disk alert at 70% / 85%, free-text and JSON columns capped |
| Standard | Paying clients, growing data: daily size history, months-to-full forecast, cache hit ratio and temp file watch, per-tenant usage |
| Advanced | Hundreds of GB, many tenants, contractual storage limits: per-tenant quotas enforced, tiered storage, sizing model in the capacity plan |

## Rules

### Minimum — always, never cut

- Disk alerts at 70% (plan) and 85% (act now) on the volume that holds `PGDATA` and `pg_wal` (`devops/monitoring-logs.md`).
- Free-text and JSON columns have size caps in the request schema and a `CHECK` in the database (`length("Notes") <= 5000`, `pg_column_size("Payload") <= 16384`), so one tenant or one bug cannot write gigabytes.
- Files, images and generated PDFs are never stored in `bytea` columns; they go to object storage with a metadata row.
- Before a big migration (new index, column rewrite, `VACUUM FULL` or `pg_repack`), check free disk ≥ the size of the affected table plus its indexes; these operations write a full new copy.
- Size numbers shown to tenants (storage used) come from their own rows only; one tenant never sees another's usage or the database totals.

### Standard — adds

- A daily job stores `pg_database_size`, and per table `pg_relation_size`, `pg_indexes_size` and `pg_total_relation_size`, plus `n_live_tup` from `pg_stat_user_tables`, in a `DbSizeHistory` table keyed by `(Day, TableName)`.
- Forecast: monthly growth from the last 90 days of history; "months until 70%" on the ops dashboard; under 6 months triggers a sizing decision (more disk, retention, archiving, or a bigger server).
- New tables are estimated before launch: expected rows per month × average row size measured on seeded data (`avg(pg_column_size(T.*))`) × 2 for indexes and bloat; written into the feature's plan.
- RAM check: `blks_hit / (blks_hit + blks_read)` from `pg_stat_database` at least 99% on the OLTP database over a week; lower, with rising read latency, means the working set no longer fits, and the fix is fewer or smaller hot indexes, archiving, or more RAM, in that order.
- `temp_files` and `temp_bytes` from `pg_stat_database` are watched; steady growth means sorts and hashes spill to disk (find the query, `quality/performance/slow-query-triage.md`) before anyone raises `work_mem` globally.
- Indexes larger than their table, or with `idx_scan = 0` for 30 days, are reviewed (`quality/performance/indexing-strategy.md`); unused indexes cost disk, RAM and write time.
- Per-tenant usage (rows per main table × average row size) is computed weekly by a job, not live, and feeds plan limits (`backend/reliability/quotas-soft-limits.md`).

### Advanced — adds

- Per-tenant storage quotas enforced at write time for free-data features (attachments metadata, custom fields, logs), with warnings at 80%.
- Hot and cold split: append-only history tables partitioned and old months archived or moved (`backend/data/partitioning-time-series.md`), so RAM holds only recent data.
- A sizing model per client tier (rows per month per entity, retention) used in quotes and in the capacity plan.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New client expects 3,000 orders a day with 5 lines each | 15k line rows a day; measured ~250 B per line row → ~1.4 GB a year for lines plus ×2 for indexes and bloat; the plan states 3 GB per year for this table |
| `pg_total_relation_size("AuditLog")` is 3× the orders table | Audit data is append-only history: partitioned by month and archived by the retention rule; its indexes reduced to what queries use |
| Cache hit ratio falls from 99.7% to 96% after a year | Working set outgrew RAM: drop unused indexes, archive closed years, then upgrade RAM; queries on recent data recover first |
| Disk at 72% and the next migration rebuilds a 40 GB table | Not run until free space ≥ 40 GB plus indexes; disk grown or old data archived first |
| Attacker tenant posts a 500 KB custom-fields JSON in a loop (under the 1 MB body limit, over the 16 KB field cap) | The schema rejects it (`400 VALIDATION_FAILED` with `Details`), the `CHECK` would reject it at the database too, and the rate limit and quota stop the loop; a 10 MB body is `413` before parsing |
| Tenant admin asks "how much storage do we use" | Answered from the weekly per-tenant job for that tenant only; never `pg_database_size` or another tenant's number |
| WAL grows to 30 GB because a replication slot is abandoned | Alert on `pg_wal` size; the slot is dropped or the replica fixed (`devops/postgres-ops.md`); the 70% disk threshold left room for it |
| Data at 100×: 20M orders become 2B rows over the years | Only recent months stay hot (partitioning or archiving), indexes stay sized to the hot range, hit ratio stays ≥ 99%; the forecast flagged it a year ahead |
| Twice / parallel: the size job runs twice for the same day after a restart | `ON CONFLICT ("Day", "TableName") DO NOTHING`; one row per table per day |
| Sizes taken right after a bulk delete | Disk does not shrink (space is reused, not returned); the forecast uses live tuple counts alongside sizes, and space is reclaimed only by archiving to new tables or `pg_repack` with free disk |

## Example — Standard, Bun + Drizzle

```sql
CREATE TABLE "DbSizeHistory" (
  "Day" date NOT NULL,
  "TableName" text NOT NULL,
  "TableBytes" bigint NOT NULL,
  "IndexBytes" bigint NOT NULL,
  "TotalBytes" bigint NOT NULL,
  "LiveRows" bigint NOT NULL,
  PRIMARY KEY ("Day", "TableName")
);
```

```ts
export async function RecordDbSizes(Day: string) {
  await db.execute(sql`
    INSERT INTO "DbSizeHistory" ("Day", "TableName", "TableBytes", "IndexBytes", "TotalBytes", "LiveRows")
    SELECT ${Day}::date, S.relname, pg_relation_size(S.relid), pg_indexes_size(S.relid), pg_total_relation_size(S.relid), S.n_live_tup
    FROM pg_stat_user_tables S
    UNION ALL
    SELECT ${Day}::date, '__database', 0, 0, pg_database_size(current_database()), 0
    ON CONFLICT ("Day", "TableName") DO NOTHING`)
}

export async function MonthsUntilDiskThreshold(DiskBytes: number, Threshold = 0.7) {
  const [Row] = await db.execute<{ NowBytes: string; ThenBytes: string; Days: number }>(sql`
    WITH D AS (SELECT "Day", "TotalBytes" FROM "DbSizeHistory" WHERE "TableName" = '__database'),
      L AS (SELECT * FROM D ORDER BY "Day" DESC LIMIT 1),
      F AS (SELECT * FROM D WHERE "Day" <= (SELECT "Day" FROM L) - 90 ORDER BY "Day" DESC LIMIT 1)
    SELECT L."TotalBytes" AS "NowBytes", F."TotalBytes" AS "ThenBytes", L."Day" - F."Day" AS "Days" FROM L, F`)
  if (!Row?.Days) return null
  const PerMonth = ((Number(Row.NowBytes) - Number(Row.ThenBytes)) / Row.Days) * 30.4
  const Room = DiskBytes * Threshold - Number(Row.NowBytes)
  return PerMonth <= 0 ? Infinity : Math.max(0, Room / PerMonth)
}
```

```sql
SELECT round(100.0 * sum(blks_hit) / nullif(sum(blks_hit) + sum(blks_read), 0), 2) AS "HitPct",
       sum(temp_files) AS "TempFiles", pg_size_pretty(sum(temp_bytes)) AS "TempBytes"
FROM pg_stat_database WHERE datname = current_database();
```

`RecordDbSizes` runs from the scheduled-jobs system once per Cairo day (`backend/workflows/scheduled-jobs.md`); the table holds operational data with no tenant rows, so it is readable only by the ops role, never by an API route. Byte counts are converted to `Number` only for the forecast ratio (precise to well past a petabyte). `pg_stat_database` counters reset with `pg_stat_reset`; compare deltas between two readings, not totals since an unknown reset.

Other stacks: managed Postgres exposes the same functions plus the provider's storage metrics; MySQL uses `information_schema.TABLES` (`DATA_LENGTH`, `INDEX_LENGTH`).

## Verify

- [ ] `[M]` Disk alerts at 70% and 85% fire on a test volume.
- [ ] `[M]` Every `text`/`jsonb` column written from user input has a schema cap and a `CHECK`.
- [ ] `[S]` `DbSizeHistory` has a row per table for each of the last 7 days; the forecast shows on the ops dashboard.
- [ ] `[S]` Cache hit ratio over the last week ≥ 99% (two readings a week apart, deltas).
- [ ] `[A]` A tenant over its storage quota gets the documented warning at 80% and refusal at 100%.

## Pitfalls

- **Sizing from `COUNT(*)` × a guessed row size** → off by 2–5× (indexes, TOAST, bloat) → measure `pg_total_relation_size` and `pg_column_size`.
- **Files in `bytea`** → huge backups, slow restores, RAM wasted → object storage.
- **Raising `work_mem` to fix temp files** → out of memory under load → fix the query.
- **Planning disk without WAL and rebuild room** → full disk during a migration → 70% rule.

## Related

`devops/postgres-ops.md` · `devops/disk-full-runbook.md` · `quality/performance/vacuum-bloat.md` · `quality/performance/indexing-strategy.md` · `backend/data/partitioning-time-series.md` · `backend/data/archiving-cold-data.md` · `backend/reliability/quotas-soft-limits.md` · `quality/testability/load-tests.md`
