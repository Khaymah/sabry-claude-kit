# Supplier price lists

- **Situation:** "قايمة اسعار المورد", the supplier sent a new Excel price list, price breaks by quantity, a price increase from the first of next month, which supplier is cheapest for this item, the PO took last year's price, prices per carton vs per piece, supplier prices including or excluding VAT, prices in USD, "who changed the supplier price?".
- **Skip when:** prices we charge customers (`domains/commerce/b2b-price-lists-credit-terms.md`, `domains/commerce/promotions-pricing-rules.md`); the buyer types the price on every PO and nobody compares suppliers.
- **Decision:** supplier prices are effective-dated rows `SupplierPrices(TenantId, SupplierId, VariantId, UnitCode, Currency, MinQuantity, UnitPriceMinor, ValidFrom, ValidTo)`, excluding VAT, kept non-overlapping per key by an exclusion constraint; a PO line takes the row in force on the PO's Cairo date with the largest `MinQuantity` not above the ordered quantity and stores that price on the line; supplier files are imported through a staged, validated, previewed and idempotent import that closes the covering rows and inserts the new ones in one transaction. Column names and approval thresholds are defaults when the project has none; dated rows, the price stored on the PO line and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One price per supplier and item, PO prefilled, buyer may override with permission |
| Standard | Dated prices, quantity breaks, unit-aware prices, Excel import with preview, supplier comparison |
| Advanced | Approval for increases above a threshold, foreign-currency lists, promotions, price-variance alerts at billing |

## Rules

### Minimum — always, never cut

- A PO line stores `UnitPriceMinor`, `UnitCode`, `Currency` and the `SupplierPriceId` it came from; a later price change never changes an existing PO (`backend/data/money.md`).
- The price is chosen on the server from the supplier, variant, unit and PO date; the client sends quantity only. Overriding the price needs `Purchasing.OverridePrice` and a reason, audited (`backend/data/audit-log.md`).
- Prices are positive integers in minor units; `MinQuantity` an integer ≥ 1 in the price's unit; `ValidFrom` a date, `ValidTo` null or after it → else `400 VALIDATION_FAILED` with `Details`. Every read and write filters `TenantId`; another tenant's supplier or variant → `404`.
- Stored prices exclude VAT. A list quoted with VAT is converted on import with the VAT rate row in force (`domains/billing/vat-egypt.md`), rounded half-up once per price.

### Standard — adds

- Non-overlap in the database: `EXCLUDE USING gist ("TenantId" WITH =, "SupplierId" WITH =, "VariantId" WITH =, "UnitCode" WITH =, "Currency" WITH =, "MinQuantity" WITH =, daterange("ValidFrom", "ValidTo") WITH &&)`, which needs `CREATE EXTENSION btree_gist` (`backend/data/effective-dating.md`).
- A price per carton applies to cartons; a PO in pieces converts through `ProductUnits` (`backend/data/units-of-measure.md`): line total = `QuantityBase × UnitPriceMinor ÷ FactorToBase`, half-up once per line. Quantity breaks compare in base units.
- Import (`backend/files/idempotent-imports.md`): upload → staging rows (at most 50,000, file at most 10 MB) → per-row errors (unknown supplier code, unit not allowed, price ≤ 0, overlapping dates) → preview of new / changed (with % change) / unchanged / not in the file → apply. Rows absent from the file are not closed unless the buyer ticks "close missing". The same file (by SHA-256) for the same supplier is applied once.
- Apply, in one transaction under a per-supplier advisory lock: close each covering open row (`ValidTo = new ValidFrom`), insert the new rows; a conflict with an already future-dated row → `409 PRICE_PERIOD_OVERLAP` naming the rows, nothing applied.
- A back-dated `ValidFrom` (before today) needs `Purchasing.BackdatePrices`; issued POs keep their stored price either way.
- Comparison screen per variant and quantity: each supplier's price in force, lead time, MOQ, pack size and quality score (`domains/inventory/receiving-quality-inspection.md`), sorted by landed unit cost estimate.

### Advanced — adds

- Increases above the owner's threshold (default 10%) need approval before apply (`backend/workflows/approvals.md`).
- Foreign-currency lists stay in their currency; comparison converts at the rate of the day (`domains/accounting/multi-currency.md`), the PO keeps the list currency.
- At billing, a bill unit price above the PO price by more than the tolerance holds the bill (`domains/accounting/accounts-payable.md` three-way match).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Breaks: 1+ at 10.00, 100+ at 9.50, 500+ at 9.00; PO for 250 | 9.50 (largest break ≤ 250) |
| New price from 1 March; PO dated 28 February 23:30 Cairo | Old price: the PO date is the Cairo date, not UTC or the delivery date |
| Price per carton of 24 at 240.00; PO for 30 pieces | 30 × 24,000 ÷ 24 = 30,000 piasters |
| List quoted with VAT 114.00 at 14% | Stored 100.00 excl. VAT, from the dated VAT row |
| Import has a row overlapping an existing future price | `409 PRICE_PERIOD_OVERLAP`; the whole import is not applied |
| Same Excel file uploaded twice for the same supplier | Second upload returns the first import's result |
| 60,000 rows, a price of `-5`, a text price `"١٢٫٥٠"`, an unknown unit | Over the cap → `400` before staging; bad rows listed per row with field and code; Arabic-Indic digits normalised like money input |
| Supplier code or variant of another tenant in the file | Row error "unknown"; never matched across tenants |
| Data at 100× (300 suppliers, 2M price rows) | PO lookup uses index `(TenantId, SupplierId, VariantId, UnitCode, ValidFrom DESC)` and returns one row; import applies with two set-based statements from staging, never row by row |
| Twice / parallel: two buyers apply two imports for the same supplier | Advisory lock per `(TenantId, SupplierId)` serialises them; the second sees the first's rows and may hit `409 PRICE_PERIOD_OVERLAP` |
| Twice / parallel: PO created while an import applies | The PO reads either the old or the new row (one snapshot), stores it, and never changes afterwards |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PriceForPoLine(Tx: Tx, TenantId: string, Q: { SupplierId: string; VariantId: string; UnitCode: string; QuantityInUnit: number; PoDate: string; Currency: string }) {
  if (!Number.isSafeInteger(Q.QuantityInUnit) || Q.QuantityInUnit <= 0 || Q.QuantityInUnit > 1_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  const [Row] = await Tx.select({ Id: SupplierPrices.Id, UnitPriceMinor: SupplierPrices.UnitPriceMinor }).from(SupplierPrices)
    .where(and(eq(SupplierPrices.TenantId, TenantId), eq(SupplierPrices.SupplierId, Q.SupplierId), eq(SupplierPrices.VariantId, Q.VariantId),
      eq(SupplierPrices.UnitCode, Q.UnitCode), eq(SupplierPrices.Currency, Q.Currency), lte(SupplierPrices.MinQuantity, Q.QuantityInUnit),
      lte(SupplierPrices.ValidFrom, Q.PoDate), sql`(${SupplierPrices.ValidTo} IS NULL OR ${SupplierPrices.ValidTo} > ${Q.PoDate})`))
    .orderBy(desc(SupplierPrices.MinQuantity)).limit(1)
  if (!Row) throw new AppError("SUPPLIER_PRICE_MISSING", 409, { VariantId: Q.VariantId, UnitCode: Q.UnitCode })
  return { SupplierPriceId: Row.Id, UnitPriceMinor: String(Row.UnitPriceMinor) }
}

export async function ApplyPriceImport(Tx: Tx, TenantId: string, SupplierId: string, ImportId: string) {
  await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${TenantId + ":" + SupplierId}, 0))`)
  await Tx.execute(sql`
    UPDATE "SupplierPrices" P SET "ValidTo" = S."ValidFrom"
    FROM "SupplierPriceStaging" S
    WHERE S."TenantId" = ${TenantId} AND S."ImportId" = ${ImportId} AND S."Error" IS NULL
      AND P."TenantId" = ${TenantId} AND P."SupplierId" = ${SupplierId} AND P."VariantId" = S."VariantId" AND P."UnitCode" = S."UnitCode"
      AND P."Currency" = S."Currency" AND P."MinQuantity" = S."MinQuantity"
      AND P."ValidFrom" < S."ValidFrom" AND (P."ValidTo" IS NULL OR P."ValidTo" > S."ValidFrom")`)
  await Tx.execute(sql`
    INSERT INTO "SupplierPrices" ("TenantId", "SupplierId", "VariantId", "UnitCode", "Currency", "MinQuantity", "UnitPriceMinor", "ValidFrom", "ValidTo", "ImportId")
    SELECT ${TenantId}, ${SupplierId}, "VariantId", "UnitCode", "Currency", "MinQuantity", "UnitPriceMinor", "ValidFrom", NULL, ${ImportId}
    FROM "SupplierPriceStaging" WHERE "TenantId" = ${TenantId} AND "ImportId" = ${ImportId} AND "Error" IS NULL`)
}
```

The caller wraps `ApplyPriceImport` in one transaction, maps the exclusion-constraint violation (SQLSTATE `23P01`, read with `PgCode` from `backend/data/advisory-locks.md` because drizzle-orm 0.44+ wraps driver errors; never log or return the raw error, whose message carries the SQL and parameters) to `409 PRICE_PERIOD_OVERLAP` and marks the import applied with a guarded status update, so a second apply finds it applied. Staging rows were validated and tenant-matched before this runs. When no row exists in the PO's unit, the caller looks up the supplier's list unit (from `SupplierItems`) and converts with the stored factor. A new row starting on the same day as an open row is an overlap, not a silent replacement. `hashtextextended` needs PostgreSQL 11+. The constraint, the close-and-insert pair and a same-day re-import (`23P01`) were run on PostgreSQL 16 with untyped parameters.

Other stacks: Odoo "vendor pricelists" (`product.supplierinfo` with min qty and dates) and ERPNext "Item Price" per supplier price list follow the same shape; keep the PO's stored price.

## Verify

- [ ] `[M]` Changing a supplier price leaves existing PO lines unchanged.
- [ ] `[M]` A PO line price sent by the client is ignored unless the user holds the override permission.
- [ ] `[S]` Overlapping dated rows cannot be inserted, even by direct SQL.
- [ ] `[S]` Importing the same file twice applies it once; a file with one overlapping row applies nothing.
- [ ] `[S]` Quantity breaks and carton prices give the expected line totals.
- [ ] `[A]` A 15% increase waits for approval before apply.

## Pitfalls

- **One `Price` column per supplier-item, overwritten** → no history, POs and bills cannot be checked → dated rows.
- **Price chosen by delivery date or "today" for an old PO** → reprinted POs change → PO date, stored on the line.
- **Import that updates rows one by one with no preview** → a wrong column wipes all prices → staging, preview, one transaction.
- **Mixing VAT-inclusive and exclusive prices** → cost and margin off by 14% → exclude VAT on import.

## Related

`backend/data/effective-dating.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/inventory/reorder-points.md` · `backend/data/units-of-measure.md` · `backend/files/idempotent-imports.md` · `domains/accounting/accounts-payable.md` · `domains/billing/vat-egypt.md`
