# Large report exports

- **Situation:** "export all orders to Excel", exports of hundreds of thousands of rows, an export that times out or crashes the server, "the file doesn't match the screen", Arabic broken in Excel, phone numbers losing the leading zero, who may download an export.
- **Skip when:** small exports under the sync cap; CSV basics (BOM, formula injection) are in `backend/files/import-export.md`, streaming and memory in `quality/performance/memory.md`.
- **Decision:** a large export is a job that reads one consistent snapshot (`REPEATABLE READ READ ONLY`, keyset batches) through the same filter builder as the screen, streams the file to private storage, and is downloaded through an expiring link that re-checks the requester; cell types are decided per column (ids and phones as text, money from minor units, dates in the tenant's zone).

## Levels

| Level | Pick when |
|---|---|
| Minimum | Sync streamed CSV under the cap, job above it |
| Standard | Production: `Exports` table, progress, Excel, limits per tenant, cleanup, audit |
| Advanced | Millions of rows, exports from a replica or warehouse, column masking per permission |

## Rules

### Minimum — always, never cut

- The export query uses the report's filter builder and metric (`backend/reporting/report-definitions.md`) with tenant and scope filters; the file's row count equals the screen's total for the same filters at that moment.
- Sync only below a row cap (default 5,000 from `SystemSettings` when the project has none); above it → a job (`backend/reliability/background-jobs.md`); above a hard maximum (default 1,000,000) → `400 EXPORT_TOO_LARGE` with "narrow the filters".
- The job payload holds the `ExportId`; the job loads the requester's scope fresh, never from the payload.
- Files live in private storage; the link is signed and expires (default 24 h); the download endpoint checks tenant and that the caller is the requester (or holds the export permission for the same scope) → otherwise `404`.
- Ids, order numbers, phones, national ids and anything with leading zeros or over 15 digits are written as text, never numbers.
- Money columns come from minor units with the currency's exponent (`backend/data/money.md`): `125050` EGP → `1250.50`; never via `Number()` division.
- Dates are formatted in the tenant's zone, and the header says so (`CreatedAt (Africa/Cairo)`).
- CSV gets the BOM and `SafeCell` from `backend/files/import-export.md`.

### Standard — adds

- `Exports (Id, TenantId, RequestedBy, Type, Filters jsonb, FiltersHash, Status, RowCount, FileKey, SnapshotAt, ExpiresAt, Error)`; a partial unique index on `(TenantId, RequestedBy, Type, FiltersHash) WHERE Status IN ('Pending','Running')` returns the running export instead of a second one.
- Read in one `REPEATABLE READ READ ONLY` transaction with keyset batches of 5,000 on `(CreatedAt, Id)`; the file footer or name carries `SnapshotAt`.
- Progress: `RowCount` updated per batch; the job checks for `Cancelled` between batches and deletes its partial file.
- `Status = 'Ready'` only after the upload completes; a partial file is never served.
- Concurrency: at most 2 running exports per tenant and a global cap below the DB pool; extra requests wait in the queue with their position shown.
- Excel through the streaming writer (`exceljs` `WorkbookWriter`); over 1,048,576 rows → new sheet or CSV; Arabic-UI users get `rightToLeft` sheets and Arabic headers.
- A cleanup job deletes expired files and marks rows `Expired`.
- Exports containing personal data write an audit row with the filters (`backend/data/audit-log.md`, `security/personal-data.md`).

### Advanced — adds

- Exports over ~1M rows read from a replica (`backend/reporting/read-replicas-warehouse.md`), gzip the CSV and split into parts in a ZIP.
- Columns masked per permission (phone shown only with `Customers.ViewPhone`), same rule as the screen.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Orders inserted during a 10-minute export | Not in the file; the file matches the snapshot at `SnapshotAt`, stated in it |
| Requester loses the export permission before downloading | Download returns `404`; the file is deleted by cleanup |
| Link forwarded to a colleague in another branch | `404` for them; the link alone is never enough |
| Filters match 2M rows, maximum 1M | `400 EXPORT_TOO_LARGE` before any job starts |
| Phone `01012345678`, order number `1234567890123456789` | Text cells; leading zero and all digits kept |
| Amount `125050` minor EGP, KWD `1250500` minor | `1250.50` and `1250.500` |
| Customer name `=HYPERLINK("…")` | Written as text with the `'` prefix |
| Worker restarts mid-export | Job retried from the start, overwriting its own `FileKey`; status never `Ready` for a partial file |
| User cancels | Job stops at the next batch, deletes the partial file, status `Cancelled` |
| Old rows: orders with no `BranchId` | Included only for all-scopes users, like on screen |
| Data at 100×: 10M-row tenant | Keyset batches of 5,000 through an index on `Orders (TenantId, CreatedAt, Id)` (each batch is an index range, never a sort of the tenant), memory flat, export from a replica; the long snapshot never runs on the primary for hours |
| Twice / parallel: export clicked twice | The partial unique index returns the running export's id; one file is built |

## Example — Standard, Bun + Drizzle

```ts
export async function RunOrdersExport(ExportId: string) {
  const Job = await LoadExport(ExportId)
  if (Job.Status !== "Pending" && Job.Status !== "Running") return
  const Scope = await LoadScope(Job.TenantId, Job.RequestedBy)
  const Filter = OrdersFilterSchema.parse(Job.Filters)
  const Writer = Storage.OpenWriter(Job.FileKey)
  Writer.write("﻿" + OrderHeader(Job.Locale, Job.TimeZone))
  let Count = 0
  let Cancelled = false
  await db.transaction(async (Tx) => {
    let After: { CursorAt: string; Id: string } | undefined
    for (;;) {
      const Rows = await Tx.select({ ...OrderExportColumns, CursorAt: sql<string>`${Orders.CreatedAt}::text` }).from(Orders)
        .where(and(OrdersWhere(Filter, Scope), After ? sql`(${Orders.CreatedAt}, ${Orders.Id}) > (${After.CursorAt}::timestamptz, ${After.Id})` : undefined))
        .orderBy(Orders.CreatedAt, Orders.Id)
        .limit(5_000)
      if (!Rows.length) break
      for (const R of Rows) Writer.write(OrderCsvLine(R, Job.TimeZone))
      Count += Rows.length
      After = Rows[Rows.length - 1]
      if (await IsCancelled(Job.TenantId, ExportId)) { Cancelled = true; break }
      await db.update(Exports).set({ RowCount: Count, Status: "Running" }).where(and(eq(Exports.Id, ExportId), eq(Exports.TenantId, Job.TenantId)))
    }
  }, { isolationLevel: "repeatable read", accessMode: "read only" })
  if (Cancelled) {
    await Writer.abort()
    return Storage.Delete(Job.FileKey)
  }
  await Writer.end()
  await db.update(Exports).set({ Status: "Ready", RowCount: Count })
    .where(and(eq(Exports.Id, ExportId), eq(Exports.TenantId, Job.TenantId), eq(Exports.Status, "Running")))
}

const OrderCsvLine = (R: TOrderExportRow, Zone: string) =>
  [R.Number, R.CustomerPhone, MinorToDecimalString(R.TotalMinor, R.Currency), R.Currency, FormatLocal(R.CreatedAt, Zone), R.CustomerName]
    .map(CsvCell).join(",") + "\r\n"
```

The cursor keeps `CreatedAt` as Postgres text: a JS `Date` cannot be bound in a raw `sql` template, and it would drop the microseconds, so the next page would repeat rows. `IsCancelled` and the progress update use `db` (another connection), not `Tx`. A cancelled run stops at the next batch, aborts the upload and deletes its own partial file, so no handler races the writer; the `Ready` update is guarded on `Running`, so a cancel that lands after the last batch still never yields `Ready`. `MinorToDecimalString` (`backend/data/money.md`) splits the `bigint` with the currency exponent; `CsvCell` quotes and applies `SafeCell`.

Other stacks: Laravel `LazyCollection` with `cursor()` inside a read-only transaction; Python `server-side cursor` with `itersize`.

## Verify

- [ ] `[M]` File row count equals the screen total for the same filters.
- [ ] `[M]` Downloading another user's export returns `404`; an expired link returns `404`.
- [ ] `[M]` A phone with a leading zero and a 19-digit id open unchanged in Excel.
- [ ] `[S]` Double-click creates one export; cancel removes the partial file.
- [ ] `[S]` A 500k-row export keeps process memory flat and the file says its `SnapshotAt`.
- [ ] `[A]` A 5M-row export runs on the replica and finishes without a long transaction on the primary.

## Pitfalls

- **Export query written separately from the screen's** → "the file has more rows than the table" → one filter builder.
- **Public bucket URL as the download link** → anyone with the link has the data forever → signed, expiring, re-checked.
- **Numbers for ids and phones** → leading zeros lost, long ids rounded → text cells.
- **`LIMIT/OFFSET` batches outside a snapshot** → rows skipped or duplicated as data changes → keyset in one snapshot.

## Related

`backend/files/import-export.md` · `quality/performance/memory.md` · `frontend/tables-large-data.md` · `backend/reliability/background-jobs.md` · `backend/reporting/report-permissions.md` · `backend/data/audit-log.md` · `backend/files/signed-urls-storage.md`
