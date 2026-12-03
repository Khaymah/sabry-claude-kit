# Partition pruning

- **Situation:** a query on a partitioned table is slow even though it asks for one day, `EXPLAIN` lists every monthly partition, "we partitioned and nothing got faster", a report by Cairo day on a partitioned events table, a join to a partitioned table, lookups by id on a partitioned table, planning time growing with the number of partitions.
- **Skip when:** the table is not partitioned (`quality/performance/full-table-scans.md`); deciding whether and how to partition, creating and dropping partitions (`backend/data/partitioning-time-series.md` owns the design, the `Events` table and its jobs). This file is how queries must be written so Postgres skips the partitions they do not need.
- **Decision:** every query on a partitioned table compares the bare partition column with a bounded half-open range of instants (`"OccurredAt" >= Start AND "OccurredAt" < End` from `DayBounds` in the tenant zone), plus `TenantId`; no function or cast on the partition column, no `OR` around it, and joins that must prune carry the range explicitly. A test asserts the partitions each hot query touches. Postgres 14+ is assumed; the range cap (366 days) and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any query on a partitioned table: bare-column range predicates, tenant filter |
| Standard | Partitioned tables behind endpoints or reports: pruning tests for each hot query, joins carrying the range, lookups designed around the key |
| Advanced | Hundreds of partitions or heavy reports: planning time watched, partition-wise aggregation measured, id-to-time lookups |

## Rules

### Minimum — always, never cut

- Filter on the partition column itself: `"OccurredAt" >= $1 AND "OccurredAt" < $2`. Never `"OccurredAt"::date = …`, `date_trunc('day', "OccurredAt") = …`, `("OccurredAt" AT TIME ZONE 'Africa/Cairo')::date = …` or `extract(…)`: each one makes Postgres scan every partition.
- Day bounds come from `DayBounds(Day, Zone)` (`backend/data/time-zones.md`): SQL expressions that turn the tenant-local day into UTC instants, which Postgres folds before pruning. Any other instant (a cursor, an API `From`) is an ISO string with `Z` or an offset, cast `::timestamptz` in raw SQL; never a JS `Date` inside a raw `sql` template (the postgres driver throws).
- Every range is bounded on both sides and at most 366 days; a request without a range or with a bigger one is `400 VALIDATION_FAILED` with `Details` before any query runs.
- No `OR` that mixes the partition range with another condition (`"OccurredAt" >= $1 OR "Status" = 'Open'`); it disables pruning. Split into two queries or `UNION ALL`, each with its own range.
- `TenantId` is in every query, `UPDATE` and `DELETE` on the table; pruning reduces work, it never replaces the tenant filter.
- Raw SQL takes values as parameters; only the job that creates partitions builds identifiers (`backend/data/partitioning-time-series.md`).

### Standard — adds

- Each hot query has a test that runs `EXPLAIN (ANALYZE, FORMAT JSON)` on seeded partitions and asserts how many partitions were actually scanned (plan-time pruning removes them; execution-time pruning shows them as never executed).
- Joins: a nested loop from a small driving set prunes at run time; a hash or merge join scans every partition. When a report joins the partitioned table, add the explicit range on the partitioned side too (`AND E."OccurredAt" >= $Start AND E."OccurredAt" < $End`), even if the other table's dates imply it.
- `now()`, parameters of prepared statements and values from a scalar subquery prune at execution time (`Subplans Removed` or `never executed` in `EXPLAIN ANALYZE`); that is fine. A plain `EXPLAIN` shows pruning at executor start (`Subplans Removed`) but not pruning inside a nested loop (`never executed`), so tests use `ANALYZE`.
- Lookups by `Id` alone scan every partition's index. Endpoints that open one event take the time too (from the cursor, the URL, or the parent row), or read through a small non-partitioned table that maps `Id` to `OccurredAt`.
- Keyset pagination on the table orders by `("OccurredAt", "Id")` and keeps the range bound in every page query, so page 20 still touches one or two partitions.
- The partition column is never updated; a corrected time is a new row and a deletion, because an `UPDATE` that moves a row between partitions is a delete plus insert.

### Advanced — adds

- Planning time (`EXPLAIN (SUMMARY)` "Planning Time") watched for the hot queries; past about 500 partitions it grows noticeably: merge old months or archive them (`backend/data/archiving-cold-data.md`).
- `enable_partitionwise_aggregate` set per session for reports that group by the partition key, kept only when measured faster.
- When the partition key is the server insert time and ids are UUIDv7 generated in the same insert, an id lookup can derive a narrow time window from the id's timestamp; never with a client-supplied event time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Report "sales on 2 December" written as `WHERE "OccurredAt"::date = '2026-12-02'` | Scans every partition; rewritten as `>= 2026-12-01T22:00:00Z AND < 2026-12-02T22:00:00Z` from `DayBounds` (Cairo, winter UTC+2); touches one partition |
| Cairo day 1 July 2026 in summer time (UTC+3) | `DayBounds` gives `2026-06-30T21:00Z` to `2026-07-01T21:00Z`; the June and July partitions scanned, correct rows, never a fixed `+02:00` |
| Dashboard query `WHERE "OccurredAt" >= now() - interval '7 days'` | Pruned at execution start (`Subplans Removed`); acceptable, still bounded |
| Join from 20 orders to their events with a hash join | All partitions scanned; adding the explicit range on `Events` limits it to the months of those orders |
| Attacker: `From=1970-01-01&To=2100-01-01` to make one request scan every partition | `400 VALIDATION_FAILED` with `Details` on `To` (range over 366 days); no query runs |
| Attacker: tenant B passes tenant A's event id with a valid time | `TenantId` from the session in the `WHERE`; empty result, `404`; pruning never widens what a tenant can read |
| Lookup `GET /events/:Id` with no time | Either `400` asking for the time from the cursor or the URL, or a read through the `Id → OccurredAt` map table; never a scan of 60 partition indexes on every call |
| Filter `"OccurredAt" >= $1 OR "Status" = 'Failed'` | Rewritten as two range-bounded queries combined with `UNION ALL` (or the status filter inside the range); each prunes |
| Data at 100×: 5B rows in 60 monthly partitions, 300 dashboard queries/s | Each query touches 1–2 partitions through `(TenantId, OccurredAt)`; planning stays in the low milliseconds; a query touching 60 partitions fails its pruning test in CI |
| Twice / parallel: the same report requested by 20 users at month end | Each run prunes to the month's partitions and runs in parallel without blocking writes; heavy reports go through the report queue (`quality/performance/report-query-performance.md`) |

## Example — Standard, Drizzle

```ts
export async function ListEventsForDay(TenantId: string, Day: string, Zone: string, Cursor: TEventCursor | null) {
  const { Start, End } = DayBounds(Day, Zone)
  return db.select({ Id: Events.Id, Type: Events.Type, OccurredAt: Events.OccurredAt })
    .from(Events)
    .where(and(
      eq(Events.TenantId, TenantId),
      gte(Events.OccurredAt, Start),
      lt(Events.OccurredAt, End),
      Cursor ? sql`(${Events.OccurredAt}, ${Events.Id}) > (${Cursor.OccurredAt}::timestamptz, ${Cursor.Id}::uuid)` : undefined,
    ))
    .orderBy(asc(Events.OccurredAt), asc(Events.Id))
    .limit(100)
}

export async function ScannedPartitions(Query: SQL): Promise<string[]> {
  const [Row] = await db.execute<{ "QUERY PLAN": [{ Plan: TPlanNode }] }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${Query}`)
  const Names: string[] = []
  const Walk = (N: TPlanNode) => {
    if (N["Relation Name"] && (N["Actual Loops"] ?? 0) > 0) Names.push(N["Relation Name"])
    N.Plans?.forEach(Walk)
  }
  Walk(Row["QUERY PLAN"][0].Plan)
  return [...new Set(Names)]
}

test("day list touches one partition", async () => {
  const { Start, End } = DayBounds("2026-12-02", "Africa/Cairo")
  const Q = sql`SELECT "Id" FROM "Events" WHERE "TenantId" = ${TenantId} AND "OccurredAt" >= ${Start} AND "OccurredAt" < ${End}`
  expect(await ScannedPartitions(Q)).toEqual(["Events_2026_12"])
})
```

`DayBounds` returns SQL expressions (`backend/data/time-zones.md`), so they embed in raw `sql` safely. `TEventCursor` is `{ OccurredAt: string; Id: string }` with an ISO instant. `TPlanNode` is a small type for the JSON plan (`"Relation Name"`, `"Actual Loops"`, `Plans`). The test seeds partitions for the surrounding months so a missing prune would show them; partitions removed at plan time are absent from the plan, and those skipped at run time have zero loops.

Other stacks: any ORM works if the generated SQL keeps the bare column; check it with the same `EXPLAIN` test. `pg_partman` changes nothing here.

## Verify

- [ ] `[M]` `grep -rnE '"OccurredAt"\)?::date|date_trunc\([^)]*OccurredAt|OccurredAt" AT TIME ZONE' src/` finds nothing inside a `WHERE` on a partitioned table (the local-day expression in `SELECT` / `GROUP BY` is fine).
- [ ] `[M]` A range over 366 days or without an end returns `400`.
- [ ] `[S]` Each hot query's pruning test passes, asserting the exact partitions scanned.
- [ ] `[S]` Event detail endpoints never query by `Id` alone on the partitioned table.
- [ ] `[A]` Planning time of the top queries recorded; partition count under the agreed maximum.

## Pitfalls

- **Casting the partition column to `date` for "per day" filters** → every partition scanned → `DayBounds` range.
- **Plain `EXPLAIN` used to prove run-time pruning** → looks unpruned or misleads → `EXPLAIN ANALYZE`.
- **Hash join from a report table** → all months read → explicit range on the partitioned side.
- **Lookup by id only** → one index probe per partition → carry the time.

## Related

`backend/data/partitioning-time-series.md` · `backend/data/time-zones.md` · `quality/performance/full-table-scans.md` · `quality/performance/indexing-strategy.md` · `quality/performance/slow-query-triage.md` · `backend/api/pagination.md`
