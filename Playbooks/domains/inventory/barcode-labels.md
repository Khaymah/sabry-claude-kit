# Barcode scanning and stock labels

- **Situation:** scanning at the till, at receiving or during a count, "الباركود مش بيقرا الصنف", a carton barcode that should add 24 pieces, weighed items from the scale ("باركود الميزان") with grams inside the code, one product with several barcodes, a supplier barcode we have never seen, printing labels for a delivery ("طباعة استيكرات"), shelf labels after a price change, a discontinued item's barcode reused.
- **Skip when:** rendering the barcode image, label sizes, GS1 numbering and internal `20…` codes: `backend/files/barcode-qr-generation.md`; the scan-to-pick flow on a pick task: `domains/logistics/warehouse-picking.md`.
- **Decision:** a scan resolves on the server, through one `ResolveScan` function used by till, receiving, transfers and counts, to `(VariantId, QuantityBase)`: first an exact match in `VariantBarcodes(TenantId, Code, VariantId, PackSize)` (numeric GTINs stored and looked up as 14 digits), then the tenant's scale-barcode layouts for weighed items; an unknown code is `422 UNKNOWN_BARCODE` and never creates a product at the till. Labels are printed by label runs tied to their source document (a goods receipt line, a price change) and deduplicated per source. Table names, codes and layouts are defaults when the project has none; tenant-scoped lookup, server-side resolution and integer base quantities are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Manufacturer barcodes scanned at the till, one code per variant |
| Standard | Several codes per variant, carton codes with pack size, weighed items, labels from receipts and price changes |
| Advanced | Retired and reused codes with dates, supplier codes per supplier, label runs per branch printer, scan analytics |

## Rules

### Minimum — always, never cut

- The client sends the raw scanned string; the server trims it, maps Arabic-Indic digits to ASCII and rejects anything outside 1–64 characters of `[0-9A-Za-z-./]` with `400 VALIDATION_FAILED`. The client never sends the variant id or quantity it guessed.
- Lookup is `WHERE "TenantId" = $t AND "Code" = $code` on a unique index `(TenantId, Code)`; another tenant's barcode is simply unknown (`422 UNKNOWN_BARCODE`).
- A carton code resolves to its `PackSize` in base units (`backend/data/units-of-measure.md`): one scan of a 24-carton adds 24 pieces to the line, a count or a receipt, never 1.
- Numeric GTIN-8/12/13/14 are left-padded to 14 digits when saved and when scanned, so `0123456789012` (EAN-13) and `123456789012` (UPC-A) find the same row.
- An unknown code at the till is an error, not a new product. Linking a new code to an existing variant is a separate action by a role with `Catalog.EditBarcodes`, audited (`backend/data/audit-log.md`).

### Standard — adds

- Scale barcodes: `ScaleBarcodeLayouts(TenantId, Prefix, ItemDigits, ValueDigits, ValueKind)` with `ValueKind` `Grams` or `PriceMinor`, configured from the scale vendor's settings; the EAN-13 check digit is verified before parsing (`400 VALIDATION_FAILED` with `check_digit` on mismatch). The item part resolves through `ScaleItems(TenantId, ItemCode, VariantId)`.
- Weight-embedded codes give `QuantityBase` in grams directly. Price-embedded codes keep the embedded amount as the line total (what the customer saw on the sticker) and derive grams as `round(Price × 1000 ÷ PricePerKg)` for stock only; prefer weight-embedded layouts when the owner can choose.
- Several codes per variant are normal (old and new packaging, supplier codes); a code points to one variant only. Linking a code already used → `409 BARCODE_TAKEN` with the current owner variant (only if the user can see it).
- Receiving: an unknown supplier code opens "link to item" for the receiver's permitted role; the link and the received quantity commit in one transaction with the goods receipt (`domains/inventory/purchase-orders-receiving.md`).
- Label runs: `LabelRuns(TenantId, Id, SourceType, SourceId, Kind, Status, LabelCount)` unique `(TenantId, SourceType, SourceId, Kind)`; a run from a goods receipt prints one label per sellable unit received (`Quantity ÷ label unit factor`), capped at 10,000 per run, rendered by a job (`backend/files/barcode-qr-generation.md`). A reprint is a new run with `SourceType = 'Reprint'` and a reason.
- Shelf labels follow the price change: when a price row becomes effective (`backend/data/effective-dating.md`), the outbox enqueues one shelf-label run per branch with `DedupeKey = 'ShelfLabels:' + PriceChangeId + ':' + BranchId`. The till always charges the system price; a shelf price that differs is a consumer-protection risk, so confirm the display rule with the owner's lawyer.

### Advanced — adds

- Retiring a code sets `VariantBarcodes.RetiredAt` (add the column; the example's lookup already skips retired codes); a retired code no longer resolves, while old sales keep showing it. GS1 restricts reusing a GTIN for another item; confirm the current rule with GS1 Egypt before re-linking any manufacturer code.
- Supplier item codes (`SupplierItems.SupplierCode`) resolve only on that supplier's receipts.
- Scan log per till (code, result, time) for "unknown barcode" reports; codes with many misses go to the catalogue team.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Scanner sends `٦٢٢١٢٣٤٥٦٧٨٩٠` plus Enter | Digits mapped, newline trimmed, looked up as `06221234567890` |
| Carton code (pack 24) scanned 3 times at receiving | Line quantity 72 base units; three scans, one line |
| Scale code `2100123015009` with layout prefix `21`, 5 item digits, 5 gram digits | Item `00123`, 1,500 g; check digit verified first |
| Scale code with a wrong check digit | `400 VALIDATION_FAILED` (`check_digit`); never parsed into a weight |
| Code `2100999…` with no matching scale item | `422 UNKNOWN_BARCODE`, nothing added to the cart |
| Same supplier code linked to two variants by two receivers at once | Unique `(TenantId, Code)`: one wins, the other gets `409 BARCODE_TAKEN` |
| Barcode that exists only in another tenant | `422 UNKNOWN_BARCODE`; the response never reveals the other tenant's item |
| String of 5,000 characters, or binary bytes, from a faulty scanner | `400 VALIDATION_FAILED` before any query |
| Goods receipt of 3,000 pieces with labels per piece | One run of 3,000 labels, rendered by a job in chunks; the request returns the run id |
| Data at 100× (2M barcodes, 400 scans/s across tills) | One indexed point lookup per scan on `(TenantId, Code)`; layouts and scale items cached per tenant for 60 s; no `LIKE` or prefix scan |
| Twice / parallel: label run for the same receipt requested twice | Unique `(TenantId, SourceType, SourceId, Kind)`: the second gets `Created: false` and the first run's id; one render job, labels print once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ARABIC_DIGITS = /[٠-٩]/g

const Ean13Ok = (Code: string) => {
  const Sum = [...Code.slice(0, 12)].reduce((S, D, I) => S + Number(D) * (I % 2 === 0 ? 1 : 3), 0)
  return (10 - (Sum % 10)) % 10 === Number(Code[12])
}

export async function ResolveScan(Tx: Tx, TenantId: string, Raw: string) {
  const Code = Raw.trim().replace(ARABIC_DIGITS, (D) => String(D.charCodeAt(0) - 0x0660))
  if (!/^[0-9A-Za-z\-./]{1,64}$/.test(Code)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "invalid" }])
  const Key = /^(\d{8}|\d{12,14})$/.test(Code) ? Code.padStart(14, "0") : Code
  const [Hit] = await Tx.select({ VariantId: VariantBarcodes.VariantId, PackSize: VariantBarcodes.PackSize }).from(VariantBarcodes)
    .where(and(eq(VariantBarcodes.TenantId, TenantId), eq(VariantBarcodes.Code, Key), isNull(VariantBarcodes.RetiredAt))).limit(1)
  if (Hit) return { VariantId: Hit.VariantId, QuantityBase: Hit.PackSize, LineAmountMinor: null }
  const Layout = /^\d{13}$/.test(Code) ? (await LayoutsFor(Tx, TenantId)).filter((L) => Code.startsWith(L.Prefix)).sort((A, B) => B.Prefix.length - A.Prefix.length)[0] : undefined
  if (!Layout) throw new AppError("UNKNOWN_BARCODE", 422)
  if (!Ean13Ok(Code)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "check_digit" }])
  const ItemCode = Code.slice(Layout.Prefix.length, Layout.Prefix.length + Layout.ItemDigits)
  const Value = Number(Code.slice(12 - Layout.ValueDigits, 12))
  const [Item] = await Tx.select({ VariantId: ScaleItems.VariantId, PricePerKgMinor: ScaleItems.PricePerKgMinor }).from(ScaleItems)
    .where(and(eq(ScaleItems.TenantId, TenantId), eq(ScaleItems.ItemCode, ItemCode))).limit(1)
  if (!Item || Value <= 0) throw new AppError("UNKNOWN_BARCODE", 422)
  if (Layout.ValueKind === "Grams") return { VariantId: Item.VariantId, QuantityBase: Value, LineAmountMinor: null }
  return { VariantId: Item.VariantId, QuantityBase: Math.max(1, Math.round((Value * 1000) / Item.PricePerKgMinor)), LineAmountMinor: Value }
}

export async function RequestLabelRun(Tx: Tx, Ctx: Ctx, Run: { SourceType: string; SourceId: string; Kind: string; LabelCount: number }) {
  if (!Number.isSafeInteger(Run.LabelCount) || Run.LabelCount < 1 || Run.LabelCount > 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "LabelCount", Code: "out_of_range", Params: { Max: 10_000 } }])
  const [Created] = await Tx.insert(LabelRuns).values({ TenantId: Ctx.TenantId, ...Run, Status: "Queued", CreatedBy: Ctx.UserId })
    .onConflictDoNothing({ target: [LabelRuns.TenantId, LabelRuns.SourceType, LabelRuns.SourceId, LabelRuns.Kind] }).returning({ Id: LabelRuns.Id })
  if (Created) {
    await Enqueue(Tx, Ctx.TenantId, "Labels.Render", { LabelRunId: Created.Id })
    return { LabelRunId: Created.Id, Created: true }
  }
  const [Existing] = await Tx.select({ Id: LabelRuns.Id }).from(LabelRuns).where(and(eq(LabelRuns.TenantId, Ctx.TenantId),
    eq(LabelRuns.SourceType, Run.SourceType), eq(LabelRuns.SourceId, Run.SourceId), eq(LabelRuns.Kind, Run.Kind)))
  return { LabelRunId: Existing.Id, Created: false }
}
```

`LayoutsFor` reads `ScaleBarcodeLayouts` for the tenant through a 60-second cache; the longest matching prefix wins, so `21` and `2` can coexist. The value digits sit just before the check digit in the layouts this example assumes; a layout with a price check digit in the middle adds an offset column. `PricePerKgMinor` is the effective price `CHECK (> 0)`. The caller checks that `SourceId` belongs to the tenant (`404` otherwise) and computes `LabelCount` from the source document on the server; the render job is idempotent on the run id (`backend/reliability/background-jobs.md`).

Other stacks: the same resolution order works anywhere; keep it on the server even when the till is offline-first, and re-resolve queued scans on sync (`mobile/offline-sync.md`).

## Verify

- [ ] `[M]` A code that exists only in tenant B returns 422 for tenant A.
- [ ] `[M]` A carton scan adds its pack size in base units to a count line.
- [ ] `[S]` UPC-A `123456789012` and EAN-13 `0123456789012` resolve to the same variant.
- [ ] `[S]` A scale code with a bad check digit is rejected; a good one gives the right grams.
- [ ] `[S]` Requesting labels twice for one receipt creates one run.
- [ ] `[A]` A retired code no longer resolves; its history still shows on old sales.

## Pitfalls

- **Resolving the barcode in the browser and sending `VariantId`** → stale catalogues sell the wrong item and carton scans count as 1 → resolve on the server.
- **Auto-creating a product on an unknown scan** → duplicate items with no cost → link through a permitted role.
- **Storing GTINs as typed** → the same item is "unknown" depending on the scanner's UPC/EAN setting → normalise to 14 digits.
- **Parsing scale codes without the check digit** → a misread sells 9 kg instead of 0.9 kg → verify first.

## Related

`backend/files/barcode-qr-generation.md` · `domains/commerce/product-variants-skus.md` · `backend/data/units-of-measure.md` · `domains/logistics/warehouse-picking.md` · `domains/inventory/purchase-orders-receiving.md` · `backend/data/effective-dating.md` · `domains/inventory/stock-counts.md`
