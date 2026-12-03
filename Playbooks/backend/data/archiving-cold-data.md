# Archiving cold data

- **Situation:** "orders from 2019 slow everything down", move old closed records out of the main tables but keep them readable, an archive screen or "include archived" search, exporting old months to files, archived data needed for an audit or a dispute, restoring an archived record.
- **Skip when:** the data can be deleted at expiry: `backend/data/data-retention.md`. Time-partitioned tables archive by detaching a partition (`backend/data/partitioning-time-series.md`). A user's "archive" button that hides a record: `backend/data/soft-delete.md`. Reporting copies: `backend/reporting/read-replicas-warehouse.md`.
- **Decision:** rows that are final (closed status, no open references) and older than a per-type age move in batches from the hot table to a same-shaped table in an `archive` schema of the same database, children first, each batch one transaction using `DELETE … RETURNING` feeding an `INSERT`, so a row is in exactly one place; archived rows are read-only and readable through a separate, date-bounded endpoint; export to object storage and deletion from the database happen only after the retention rule says so and the export's row count is verified. Ages, schema names and codes are defaults when the project has none; the tenant filter, atomic moves and retention law are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Nothing archived; old rows excluded from hot queries by status and date indexes |
| Standard | Hot tables past tens of millions of rows with years of closed records: archive schema, nightly move, archive read endpoint |
| Advanced | Very old data to object storage (compressed, checksummed), restore on request, per-tenant policies |

## Rules

### Minimum — always, never cut

- Eligibility is explicit per type and checked in SQL: final status (`Delivered`, `Cancelled`, `Closed`), age by the record's own closing date (default 24 months), and no open reference (open return, unpaid balance, open dispute, legal hold). A row that fails any check stays hot.
- A move is atomic: in one transaction, `WITH Moved AS (DELETE FROM hot … RETURNING …) INSERT INTO archive.… SELECT … FROM Moved`, with explicit column lists on both sides.
- Children move before parents in the same transaction (order lines, then orders), so hot foreign keys hold at every step; foreign keys between archive tables are `DEFERRABLE INITIALLY DEFERRED` (a line lands in the archive before its order, and an immediate key rejects it). Rows that reference a moved row from another table either move with it or block eligibility.
- Every move and archive read filters by `TenantId`; archived ids looked up by another tenant → `404`.
- Archived rows are read-only: the app role has `SELECT` and `INSERT` on the archive tables (the move job's role also `DELETE` for restore), and no edit endpoint exists for them.
- Archive tables get every migration the hot table gets, in the same migration file; a test compares the hot table, the archive table and the move's column list, because a column missing from the move's list is silently dropped.

### Standard — adds

- The move runs nightly off-peak in batches of 1,000 parents chosen with `FOR UPDATE SKIP LOCKED`, under a per-run time budget, with a metric of rows moved per table; vacuum handles the dead rows (`quality/performance/vacuum-bloat.md`).
- Rows changed in the last 90 days are never eligible, whatever their status, so a record a user is working on does not move under them.
- Archive tables index what the archive screen filters on: `(TenantId, ClosedAt)` and the business number; no other hot-path indexes.
- Archive reads: a separate endpoint or an `IncludeArchived=true` flag that requires a date range of at most 366 days and paginates; global search, dashboards and default lists never touch the archive.
- Lookups by id or number that miss the hot table check the archive and return the record with `IsArchived: true`; writes on an archived id → `409 RECORD_ARCHIVED`.
- Numbers and unique keys stay unique across hot and archive because they are never reused (`backend/data/ids-and-numbers.md`); restore checks the hot unique keys anyway.
- Moving out removes the row from search indexes and caches through an outbox event in the same transaction (`architecture/events-side-effects.md`).

### Advanced — adds

- Export to object storage per tenant and month as compressed JSONL with a manifest (row counts per table, SHA-256 of each file), in a tenant-prefixed private path (`backend/files/signed-urls-storage.md`); the database copy is deleted only after reading the file back and matching counts, and only when retention allows.
- Restore on request moves a record back with the same atomic pattern (parent first, then children), audited with the requester and reason.
- Per-tenant age settings within bounds from `SystemSettings`; tenants under legal hold are skipped.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order closed 3 years ago but with an open return | Not eligible; stays hot until the return closes |
| Archive job killed halfway through batch 37 | That batch's transaction rolls back: every row is either hot or archived, never both or neither; the next run continues |
| User opens an archived order by its link | Hot lookup misses, archive lookup hits: shown read-only with `IsArchived: true` |
| User tries to edit or refund an archived order | `409 RECORD_ARCHIVED`; a refund needs a restore first (audited) |
| A migration added `Channel` to `Orders` but not to `archive.Orders` or the move | The column-list test (hot vs archive vs the move's lists) fails in CI; without it the move would copy every listed column and silently drop `Channel` |
| "Include archived" search with no date range, or a 5-year range | `400 VALIDATION_FAILED` naming `From`/`To`; at most 366 days |
| Attacker: tenant B fetches tenant A's archived order id | Both lookups carry `TenantId` → `404 ORDER_NOT_FOUND` |
| Monthly sales report for 2023 | Reads the reporting copy or a `UNION ALL` of hot and archive for that range; the hot table alone would undercount, so reports never silently skip the archive |
| Data at 100×: 80M orders, 60M eligible | Batches of 1,000 parents through an index on `("TenantId", "Status", "ClosedAt")`, ~60,000 batches spread over nights with a time budget; hot table queries never wait more than one batch's locks |
| Twice / parallel: two archive workers, or the job and a user's edit on the same order | `SKIP LOCKED` gives each worker different rows and skips the row the user holds; the 90-day rule keeps recently edited rows out anyway |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ArchiveOrdersBatch(TenantId: string, Before: Date) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
    const Ids = (await Tx.execute<{ Id: string }>(sql`
      SELECT O."Id" FROM "Orders" AS O
      WHERE O."TenantId" = ${TenantId} AND O."Status" IN ('Delivered', 'Cancelled')
        AND O."ClosedAt" < ${Before.toISOString()}::timestamptz AND O."UpdatedAt" < now() - interval '90 days'
        AND NOT EXISTS (SELECT 1 FROM "Returns" AS R WHERE R."TenantId" = O."TenantId" AND R."OrderId" = O."Id" AND R."Status" <> 'Closed')
        AND NOT EXISTS (SELECT 1 FROM "LegalHolds" AS H WHERE H."TenantId" = O."TenantId")
      ORDER BY O."Id" LIMIT 1000 FOR UPDATE SKIP LOCKED`)).map((R) => R.Id)
    if (Ids.length === 0) return 0
    const InBatch = sql.join(Ids.map((Id) => sql`${Id}::uuid`), sql`, `)
    await Tx.execute(sql`
      WITH Moved AS (DELETE FROM "OrderLines" WHERE "TenantId" = ${TenantId} AND "OrderId" IN (${InBatch})
        RETURNING "Id", "TenantId", "OrderId", "ProductId", "Quantity", "UnitPriceMinor", "CreatedAt")
      INSERT INTO archive."OrderLines" ("Id", "TenantId", "OrderId", "ProductId", "Quantity", "UnitPriceMinor", "CreatedAt")
      SELECT "Id", "TenantId", "OrderId", "ProductId", "Quantity", "UnitPriceMinor", "CreatedAt" FROM Moved`)
    await Tx.execute(sql`
      WITH Moved AS (DELETE FROM "Orders" WHERE "TenantId" = ${TenantId} AND "Id" IN (${InBatch})
        RETURNING "Id", "TenantId", "Number", "CustomerId", "Status", "TotalMinor", "Currency", "CreatedAt", "ClosedAt")
      INSERT INTO archive."Orders" ("Id", "TenantId", "Number", "CustomerId", "Status", "TotalMinor", "Currency", "CreatedAt", "ClosedAt")
      SELECT "Id", "TenantId", "Number", "CustomerId", "Status", "TotalMinor", "Currency", "CreatedAt", "ClosedAt" FROM Moved`)
    await EnqueueMany(Tx, TenantId, Ids.map((Id) => ({ Name: "RemoveFromSearch", Data: { EntityType: "Order", EntityId: Id } })))
    return Ids.length
  })
}
```

The job loops per tenant until a batch returns 0 or the time budget ends. `InBatch` is built with `sql.join` so each id stays a bound parameter (`IN ($1, $2, …)`); 1,000 ids is well under the parameter limit. Any table that references `Orders` by foreign key (payments, invoices) moves in the same transaction before the order (into its own archive table), or that order type is not archived; never drop a foreign key to make archiving work. `Before` comes from the tenant's setting (`now − 24 months`).

Other stacks: the same SQL from any driver; Laravel `chunkById` must not be used for the move itself, because chunking outside one transaction can archive lines without their order.

## Verify

- [ ] `[M]` After a run, `count(hot) + count(archive)` per table equals the count before the run.
- [ ] `[M]` An order with an open return is never moved.
- [ ] `[S]` Killing the job mid-batch leaves no order whose lines are split between hot and archive.
- [ ] `[S]` Editing an archived order returns `409 RECORD_ARCHIVED`; opening it by link works.
- [ ] `[A]` The exported manifest's counts match the rows removed, and the file's SHA-256 matches on read-back.

## Pitfalls

- **`INSERT INTO archive … SELECT`, then `DELETE` in another transaction** → duplicates or lost rows on a crash → one statement with `DELETE … RETURNING`.
- **`SELECT *` in the move** → silently misaligned columns after a migration → explicit column lists.
- **Archiving by age only** → open disputes and refunds disappear from work queues → eligibility includes open references.
- **Reports reading only the hot table** → last year's numbers drop overnight → union or the reporting copy.

## Related

`backend/data/data-retention.md` · `backend/data/partitioning-time-series.md` · `backend/data/soft-delete.md` · `backend/reporting/read-replicas-warehouse.md` · `quality/performance/vacuum-bloat.md` · `backend/reliability/background-jobs.md`
