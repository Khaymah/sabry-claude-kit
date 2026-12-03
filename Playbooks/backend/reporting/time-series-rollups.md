# Time-series rollups

- **Situation:** counts or readings over time (page views per hour, API calls per day, orders per hour, sensor or GPS readings, usage per tenant), "the raw table is too big", hourly then daily then monthly rollups, keep raw data 90 days, charts with missing hours, averages that look wrong.
- **Skip when:** daily sales tiles from orders (`backend/reporting/dashboards-kpis.md` owns `DailySales`); ops metrics of the servers (`quality/observability/metrics.md`); billing totals from usage (`domains/saas/usage-metering.md`).
- **Decision:** raw points are appended to a time-partitioned table; rollups at fixed grains (UTC hour, tenant-local day, tenant-local month) store only re-aggregatable state (`Count`, `Sum`, `Min`, `Max`) and are recomputed per dirty bucket from the level below, never incremented from app code; raw partitions are dropped after their retention while rollups stay, and each query reads the coarsest grain that fits its range and fills empty buckets with `generate_series`. Retention, grains and caps are defaults when the project has none; the tenant filter, recompute-not-increment and range caps are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Under ~10M raw rows: live `GROUP BY` on an index with gap filling |
| Standard | Partitioned raw table, hourly and daily rollups, late data, retention |
| Advanced | Thousands of points per second, TimescaleDB or ClickHouse, approximate distinct counts |

## Rules

### Minimum — always, never cut

- Averages are stored as `Sum` and `Count` and divided at read time; an average of averages is never computed (a day with one reading must not weigh as much as a day with a thousand).
- `Min` and `Max` roll up; medians, percentiles and distinct counts do not: they are computed from raw for each grain while raw is kept, or stored per grain when computed.
- Hour buckets are UTC (`date_trunc('hour', "At")`); day and month buckets are the tenant's local calendar (`backend/data/time-zones.md`).
- Gaps: the query generates every bucket in the range and left-joins the data; empty buckets give `Count = 0` and `null` for average, min and max (no data is not zero).
- Each grain has a maximum range (default hour ≤ 7 days, day ≤ 366 days, month beyond) and at most 500 points per series (`frontend/charts-dashboards-ui.md`); more → `400 VALIDATION_FAILED`.
- Every query filters by `TenantId`; a series id of another tenant → `404 SERIES_NOT_FOUND`.

### Standard — adds

- Raw `Points (TenantId, SeriesId, At, Value)` partitioned by month (daily above ~50M rows a month) with partitions created ahead by a job or `pg_partman`; index `(TenantId, SeriesId, At)` per partition.
- Retention by dropping partitions (default raw 90 days, hourly 13 months, daily and monthly kept), never `DELETE` (`quality/performance/vacuum-bloat.md`).
- `HourlyRollups (TenantId, SeriesId, BucketStart, Count, Sum, Min, Max, ComputedAt)` and `DailyRollups (TenantId, SeriesId, Day date, …)` with primary keys on the bucket.
- Ingest marks dirty buckets in `DirtyBuckets (TenantId, SeriesId, Grain, Bucket)` (unique) in the same transaction; a job recomputes them each minute under an advisory lock; a nightly job recomputes the last 2 days.
- Late points are accepted up to a lateness limit (default 7 days, longer than any device queue); older points are rejected and counted, because their raw partition may already be gone.
- Local days come from UTC hours only when the zone's offset is whole hours (Cairo is +2 or +3); a zone with a half-hour offset builds days from raw.

### Advanced — adds

- TimescaleDB continuous aggregates when the project already runs TimescaleDB; ClickHouse `AggregatingMergeTree` for very high volume.
- Approximate distinct counts (the `hll` extension, when installed) stored per bucket so they can be merged; labelled approximate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A reading arrives 2 hours late | Its hour, local day and month are marked dirty and recomputed within a minute |
| A reading 10 days old | Rejected `POINT_TOO_LATE`, counted in a metric; no row, no dirty bucket |
| Daily average temperature: 1 reading on Monday, 1,000 on Tuesday, weekly average | `sum(Sum) / sum(Count)` over the week, never the mean of the two daily averages |
| An hour with no readings | `Count = 0`, average `null`; the chart breaks the line instead of drawing zero |
| Last Thursday of October (Cairo DST ends) | That local day has 25 hourly buckets; the daily rollup includes all of them |
| Monthly unique visitors | Its own distinct count from raw (or merged `hll`), never the sum of daily uniques |
| `Grain=Hour` for a 2-year range | `400 VALIDATION_FAILED` with the allowed grains for that range |
| `SeriesId` of another tenant | `404 SERIES_NOT_FOUND` |
| Old rows: years of raw points before rollups existed | A backfill job recomputes month by month in chunks before charts switch to rollups |
| Data at 100×: 500 points/s, about 43M rows a day | Daily raw partitions, one multi-row insert per batch of up to 500 points, hourly recompute reads one hour of one partition through `(TenantId, SeriesId, At)`; a year chart reads 366 daily rows; past a few thousand points/s sustained, the Advanced path (TimescaleDB or ClickHouse) |
| Twice / parallel: two workers recompute the same hour | Advisory lock per bucket, then delete and insert: identical rows either way |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecomputeHour(TenantId: string, SeriesId: string, BucketStart: Date) {
  const At = BucketStart.toISOString()
  await db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`Hour:${TenantId}:${SeriesId}:${At}`}))`)
    await Tx.delete(HourlyRollups).where(and(eq(HourlyRollups.TenantId, TenantId), eq(HourlyRollups.SeriesId, SeriesId), eq(HourlyRollups.BucketStart, BucketStart)))
    await Tx.execute(sql`
      INSERT INTO "HourlyRollups" ("TenantId", "SeriesId", "BucketStart", "Count", "Sum", "Min", "Max", "ComputedAt")
      SELECT "TenantId", "SeriesId", ${At}::timestamptz, count(*), sum("Value"), min("Value"), max("Value"), now()
      FROM "Points"
      WHERE "TenantId" = ${TenantId} AND "SeriesId" = ${SeriesId} AND "At" >= ${At}::timestamptz AND "At" < ${At}::timestamptz + interval '1 hour'
      GROUP BY "TenantId", "SeriesId"`)
  })
}

export async function DailySeries(TenantId: string, SeriesId: string, From: string, To: string) {
  return db.execute<{ Day: string; Count: number; Avg: number | null; Min: number | null; Max: number | null }>(sql`
    SELECT D."Day"::date::text AS "Day", coalesce(R."Count", 0)::int AS "Count",
      R."Sum" / nullif(R."Count", 0) AS "Avg", R."Min", R."Max"
    FROM generate_series(${From}::date, ${To}::date, interval '1 day') AS D("Day")
    LEFT JOIN "DailyRollups" R ON R."TenantId" = ${TenantId} AND R."SeriesId" = ${SeriesId} AND R."Day" = D."Day"::date
    ORDER BY D."Day"`)
}
```

A JS `Date` interpolated into a raw `sql` template makes the postgres driver throw, so the bucket travels as `toISOString()` with `::timestamptz`. `DailyRollups` is rebuilt per dirty local day from the hourly rows whose `BucketStart` falls in `DayBounds(Day, Zone)`. `DailySeries` runs after the series is loaded through the tenant filter (unknown or foreign → `404`) and after `From`/`To` are validated as dates at most 366 days apart. `Value` here is a measured quantity (`numeric` or `double precision` for sensor readings); money series use `bigint` minor units and never an average (`backend/data/money.md`).

Other stacks: TimescaleDB `time_bucket` plus continuous aggregates; ClickHouse materialized views into `AggregatingMergeTree`; InfluxDB and Prometheus only for ops metrics, not tenant data.

## Verify

- [ ] `[M]` A week's average equals `sum / count` over the raw points of that week.
- [ ] `[M]` A chart range with a quiet hour shows a gap, not a zero average.
- [ ] `[S]` A point inserted for 3 hours ago appears in the hourly and daily rollups within the freshness target.
- [ ] `[S]` Dropping a 90-day-old raw partition leaves daily charts unchanged.
- [ ] `[A]` Approximate monthly uniques stay within the stated error of an exact count.

## Pitfalls

- **Storing `Avg` per bucket** → wrong weekly and monthly averages → `Sum` + `Count`.
- **`+= 1` counters in the request path** → drift after retries and late data → recompute the bucket.
- **Daily rollup from UTC days** → Cairo's day shifted by 2–3 hours → tenant-local days.
- **Purging raw with `DELETE`** → bloat and long locks → drop partitions.

## Related

`backend/reporting/dashboards-kpis.md` · `backend/reporting/event-tracking.md` · `quality/performance/materialized-views.md` · `quality/performance/vacuum-bloat.md` · `backend/data/time-zones.md` · `frontend/charts-dashboards-ui.md`
