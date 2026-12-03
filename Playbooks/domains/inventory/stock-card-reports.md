# Stock card report

- **Situation:** "كارت الصنف", the item ledger card: opening balance, every in and out with its document, running balance and closing balance for a date range; "why is the stock 7 when we received 20?", tracing a difference back to a document, running value at cost for the accountant, the card for a branch vs for the whole company, exporting a year of movements.
- **Skip when:** the stock-on-hand list at a moment (read `StockLevels`, `domains/inventory/stock-ledger.md`); valuation totals for the books (`domains/inventory/inventory-valuation.md` month-end check); aging of stock (`domains/inventory/dead-stock-aging.md`).
- **Decision:** the card is computed only from `StockMovements`: opening = sum of `Delta` (and of `TotalCostMinor` for value) before the range's start, rows = movements in the range in `(CreatedAt, Id)` order with a running balance from a SQL window function, closing = opening plus the range; the range is in the tenant's zone via `DayBounds`, at most 366 days, keyset-paginated with each page's opening recomputed on the server; cost columns appear only for `Inventory.ViewCost`. Column names, labels and page size are defaults when the project has none; computing from movements (never from a stored running balance), tenant and branch scope and the date cap are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One branch, quantity card with documents, opening and closing |
| Standard | Value columns for permitted roles, company-wide card across branches, keyset pages, document links resolved in one query |
| Advanced | Snapshots for fast openings on years of history, batch/bin cards, exports of a full year by job |

## Rules

### Minimum — always, never cut

- Never store a running balance on movement rows; it breaks on any back-dated or concurrent insert. Compute it at read time.
- Range input: `From` and `To` are dates (`YYYY-MM-DD`), `From <= To`, at most 366 days → else `400 VALIDATION_FAILED` with `Params: { MaxDays: 366 }`; converted to UTC bounds with `DayBounds(Day, Zone)` (`backend/data/time-zones.md`), never a fixed `+02:00` (Cairo has DST).
- Every query filters `TenantId`, the variant and the branches the user may see; a branch outside the list or a variant of another tenant → `404`.
- Opening at `From` = `SUM("Delta")` of that variant and branch with `CreatedAt < Start`; closing for a range ending today must equal `StockLevels.Quantity` (a mismatch is a ledger bug, shown as a warning, never hidden).
- Each row shows date (in the tenant zone), reason label, reference document number, in, out, running balance and the user; reasons are translated labels of the stored enum (`backend/data/i18n-content.md`).

### Standard — adds

- Rows are ordered by `(CreatedAt, Id)` and paginated by keyset on that pair (`backend/api/pagination.md`), 100 rows by default, at most 500. Each page's opening = opening at `Start` + `SUM("Delta")` of range rows before the cursor, computed on the server; the client never sends a balance.
- Document numbers are resolved per page with one query per `ReferenceType` using `inArray` on that page's ids, never one query per row.
- Value columns (`TotalCostMinor` per row, running value, opening and closing value) only for roles with `Inventory.ViewCost`; otherwise the fields are absent, not zero (`backend/reporting/report-permissions.md`).
- Company card: the same query over all the user's branches; `TransferOut`/`TransferIn` rows stay visible, and goods in transit between them are shown as a separate line (`domains/inventory/transfers.md`).
- Zero-quantity rows (`CostAdjustment`) show in the value view and are hidden from the quantity-only view.
- Exports larger than one page run as a job producing a file (`backend/reporting/large-exports.md`).

### Advanced — adds

- `StockSnapshots(TenantId, BranchId, ProductId, AsOf, Quantity, ValueMinor)` monthly; opening = nearest snapshot before `Start` + movements between them (`domains/inventory/stock-ledger.md` Advanced).
- Batch card and bin card use the same pattern over batch-level and bin movements (`domains/inventory/batches-expiry.md`, `domains/inventory/bin-locations.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Range 1–31 March, 20 received on 5 March, 13 sold, opening 0 | Opening 0, rows +20 and −13 with running 20 → 7, closing 7 |
| Range 1–31 July; sale at 23:40 Cairo on 31 July (20:40 UTC, summer time) | Included in July: the end bound is 31 July 21:00 UTC from `DayBounds`, not a fixed offset or UTC dates |
| Range of 400 days, or `From` after `To` | `400 VALIDATION_FAILED` with `MaxDays: 366` |
| User without `Inventory.ViewCost` | Quantity columns only; no value fields in the JSON |
| Branch id outside the user's list, or a variant of another tenant | `404` |
| Closing for a range ending today differs from `StockLevels.Quantity` | Card shows a warning with both numbers and the reconcile job alerts; the card is not adjusted |
| Page 3 requested with a cursor | Opening of page 3 = range opening + sum of rows before the cursor, computed on the server |
| Two movements with the same `CreatedAt`, or 1 µs apart at a page edge | Ordered by `Id` as tiebreaker; the cursor keeps microseconds; running balance stable across pages, no row repeated or skipped |
| Data at 100× (hot item with 400,000 movements a year in one branch) | Index `StockMovements (TenantId, BranchId, ProductId, CreatedAt, Id)`; opening from the nearest monthly snapshot; each page one range scan of ≤ 500 rows plus one `SUM` from the snapshot date to the cursor |
| Twice / parallel: a sale is posted while the card is paged | Each page reads one snapshot; a new movement appears in later pages or a refresh, never duplicated, because order is by `(CreatedAt, Id)` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StockCard(Tx: Tx, Ctx: Ctx, Q: { BranchId: string; VariantId: string; From: string; To: string; After?: { CreatedAt: string; Id: string }; Limit: number }) {
  const Days = (Date.parse(Q.To) - Date.parse(Q.From)) / 86_400_000
  if (!(Days >= 0 && Days < 366) || !Number.isSafeInteger(Q.Limit) || Q.Limit < 1 || Q.Limit > 500) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "To", Code: "out_of_range", Params: { MaxDays: 366 } }])
  if (!Ctx.BranchIds.includes(Q.BranchId)) throw new AppError("BRANCH_NOT_FOUND", 404)
  const { Start } = DayBounds(Q.From, Ctx.Zone)
  const { End } = DayBounds(Q.To, Ctx.Zone)
  const Cursor = Q.After ? sql`AND ("CreatedAt", "Id") > (${Q.After.CreatedAt}::timestamptz, ${Q.After.Id}::uuid)` : sql``
  const OpenCut = Q.After ? sql`("CreatedAt", "Id") <= (${Q.After.CreatedAt}::timestamptz, ${Q.After.Id}::uuid)` : sql`"CreatedAt" < ${Start}`
  const Scope = sql`"TenantId" = ${Ctx.TenantId} AND "BranchId" = ${Q.BranchId} AND "ProductId" = ${Q.VariantId}`
  const [Open] = await Tx.execute<{ Quantity: string; ValueMinor: string }>(sql`
    SELECT COALESCE(SUM("Delta"), 0) AS "Quantity", COALESCE(SUM("TotalCostMinor"), 0) AS "ValueMinor"
    FROM "StockMovements" WHERE ${Scope} AND ${OpenCut}`)
  const Rows = await Tx.execute<{ Id: string; CreatedAt: string; Reason: string; ReferenceType: string; ReferenceId: string; Delta: string; TotalCostMinor: string | null; Balance: string; RunningValueMinor: string }>(sql`
    SELECT "Id", "CreatedAt", "Reason", "ReferenceType", "ReferenceId", "Delta", "TotalCostMinor",
      ${Open.Quantity}::bigint + SUM("Delta") OVER W AS "Balance",
      ${Open.ValueMinor}::bigint + SUM(COALESCE("TotalCostMinor", 0)) OVER W AS "RunningValueMinor"
    FROM "StockMovements"
    WHERE ${Scope} AND "CreatedAt" >= ${Start} AND "CreatedAt" < ${End} ${Cursor}
    WINDOW W AS (ORDER BY "CreatedAt", "Id" ROWS UNBOUNDED PRECEDING)
    ORDER BY "CreatedAt", "Id" LIMIT ${Q.Limit}`)
  const CanSeeCost = Ctx.Permissions.has("Inventory.ViewCost")
  const Shaped = Rows.map(({ TotalCostMinor, RunningValueMinor, ...R }) => (CanSeeCost ? { ...R, TotalCostMinor, RunningValueMinor } : R))
  const Last = Rows.at(-1)
  return { Opening: CanSeeCost ? Open : { Quantity: Open.Quantity }, Rows: Shaped, Next: Rows.length === Q.Limit && Last ? { CreatedAt: Last.CreatedAt, Id: Last.Id } : null }
}
```

The page opening is every movement up to the cursor (or before `Start` on the first page), so the window starts from the right balance on every page; the cursor is validated as a timestamp and a UUID at the edge. Without snapshots the opening sum scans the index from the first movement; Advanced adds the snapshot start. Numbers come back as strings from `bigint` columns and stay strings on the wire. Drizzle's postgres-js driver leaves `timestamptz` unparsed, so `CreatedAt` is PostgreSQL's text with microseconds and the cursor round-trips exactly (checked on drizzle-orm 0.45.4); never pass it through a JS `Date`, which drops the microseconds and repeats or skips rows at page edges. With node-postgres, select `"CreatedAt"::text` for the cursor.

Other stacks: the same window-function query in any SQL database with window functions (MySQL 8+, SQL Server); never compute running balances in a loop in the application.

## Verify

- [ ] `[M]` Closing for a range ending today equals `StockLevels.Quantity` after a mixed concurrent test.
- [ ] `[M]` A late-evening Cairo sale lands on the right day across a DST change.
- [ ] `[S]` Walking all pages gives the same running balances as one unpaginated query.
- [ ] `[S]` A role without `Inventory.ViewCost` receives no value fields.
- [ ] `[S]` Query count per page is constant (no per-row document lookups).
- [ ] `[A]` With monthly snapshots, a card for December of a 5-year-old item reads only that year's movements.

## Pitfalls

- **Running balance stored on each movement** → a back-dated or concurrent insert makes every later balance wrong → window function at read time.
- **UTC dates for the range** → late-evening sales fall on the next day → `DayBounds` in the tenant zone.
- **Client-supplied page opening** → wrong balances, tampering → server computes it.
- **Document number fetched per row** → 500 queries per page → one `inArray` query per reference type.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `backend/data/time-zones.md` · `backend/api/pagination.md` · `backend/reporting/report-permissions.md` · `backend/reporting/large-exports.md` · `domains/inventory/transfers.md`
