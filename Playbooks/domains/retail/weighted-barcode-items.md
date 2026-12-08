# Weighed items and scale barcodes

- **Situation:** items sold by weight at a supermarket, butcher, deli, nuts or vegetables counter (بالوزن / بالكيلو): the counter scale prints a label with a barcode starting with 2, the POS reads weight or price from it, a scale attached to the till, "the label says 1,250 but the system charged more", "the meat label can't print above 999.99", stock in kilos that never matches.
- **Skip when:** everything is sold by the piece; pre-packed items with their own fixed-price EAN are normal barcodes (`domains/retail/pos-sale-flow.md`).
- **Decision:** weighed products are stocked and sold in integer grams with `UnitFactor = 1000` and a price per kg from the branch price in force; a scale label is decoded by a per-tenant format (prefix digits, item code digits, value digits, value kind) after its EAN-13 check digit passes, a weight label is priced on the server as `round_half_up(PricePerKg × Grams ÷ 1000)`, and a price label is charged as printed with the grams derived for stock and the line flagged when the scale's price push is older than the current price. Label format, prefixes and the price-label policy the owner's scale vendor sets win; integer grams, the check digit and server pricing of weight labels are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One counter scale, weight-embedded labels |
| Standard | Several scales and branches, price changes pushed to scales, a scale on the till, returns by weight |
| Advanced | Label serial numbers, shrink and yield reports per counter, scale fleets managed centrally |

## Rules

### Minimum — always, never cut

- `Products.SaleUnit = 'Kg'`, `UnitFactor = 1000`, `ScaleCode` (the PLU printed in the label) unique per tenant among active products; stock rows and movements are in grams as `bigint` (`domains/inventory/stock-ledger.md`). Never a `numeric` or float quantity.
- Decode only after the EAN-13 check digit passes; a bad digit is `400 VALIDATION_FAILED` (`check_digit`) and the till asks for a rescan. Prefixes come from `ScaleBarcodeFormats (TenantId, Prefixes, PrefixDigits, ItemDigits, ValueDigits, ValueKind)` with `PrefixDigits + ItemDigits + ValueDigits = 12`, validated when the format is saved.
- Weight label (default): the label value is grams; the server prices it from `ResolvePrice` (`domains/retail/branch-pricing.md`) as `(PricePerKg × Grams × 2 + 1000) ÷ 2000`. The price printed on the label is never trusted for a weight label.
- Grams bounded 1–50,000 per line (owner's ceiling wins); a zero or larger value → `400 VALIDATION_FAILED`.
- The scale handles tare; the POS never subtracts packaging weight itself.
- Weight typed by hand at the till (scale offline) needs `Pos.PriceOverride` or the owner's own permission and stores `WeightSource = 'Manual'`; a scale reading stores `WeightSource = 'Scale'`.

### Standard — adds

- Price label (`ValueKind = 'Price'`): charge the printed price (the customer saw it), derive `Grams = round(LabelPrice × 1000 ÷ PricePerKg)` for stock, `PriceSource = 'ScaleLabel'`. If the branch's last successful scale push (`ScaleSyncs (BranchId, PriceVersion, SyncedAt)`) is older than the product's current price row, flag the line `ScalePriceStale` for review; never reject a sale already weighed.
- Five price digits cap a label at 999.99 EGP: meat and nuts pass that at today's prices. Prefer weight labels, or a format with 4 item digits and 6 value digits, and alert when a price label value is within 5% of its maximum.
- Scheduled price changes for weighed products are pushed to the branch scales before `EffectiveFrom` by a job; a failed push alerts the branch manager and is retried, keyed `(BranchId, PriceVersion)`.
- Promotions on weighed items are percent or per-kg amounts only; buy-X-get-Y never counts grams (`domains/retail/pos-promotions.md`).
- Returns are in grams up to the line's remaining grams, refund by cumulative share of the paid amount (`domains/commerce/returns.md` `LineRefund`).

### Advanced — adds

- Labels with a serial number: `ScaleLabels (TenantId, BranchId, BusinessDate, LabelSerial)` unique, so one label sells once.
- Yield and shrink per counter: received kilos vs sold kilos vs waste movements per week.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Label `2101234012352` (prefix 21, PLU 01234, 1,235 g, valid check) at 89.90/kg | Line 1,235 g, `GrossMinor` 11103, `UnitPriceMinor` 8990, `UnitFactor` 1000 |
| Last digit misread (check digit fails) | `400 VALIDATION_FAILED` (`check_digit`), no line; rescan |
| Prefix 2 barcode whose PLU has no active product | `404 BARCODE_NOT_FOUND`; never priced as a free item |
| Price label 450.00 for beef at 360.00/kg | Charged 450.00; stock −1,250 g; `PriceSource = 'ScaleLabel'` |
| Beef price raised this morning, scale push failed | Price labels charge the printed (old) price and are flagged `ScalePriceStale`; the push failure alerted at 07:00 |
| 2.8 kg of nuts at 400.00/kg on a 5-digit price label (would be 1,120.00, above 999.99) | Scale cannot print it; the till never guesses the price; the owner switches that counter to weight labels or a 6-value-digit format |
| Same unserialised label scanned twice | Second scan asks the cashier to confirm (two identical packs are possible); with serial labels → `409 LABEL_ALREADY_SOLD` |
| Hand-typed 0.9 kg when the scale is offline, cashier without the permission | `403 FORBIDDEN`; with it the line stores `WeightSource = 'Manual'` and appears in the override report |
| Another tenant's PLU in a label | The lookup filters `TenantId`: `404 BARCODE_NOT_FOUND` |
| Stock received as 25 kg sacks | Receiving converts to 25,000 g once at the edge; sales and counts never mix kilos and grams |
| Data at 100×: 5,000 PLUs, 1,000 label scans a minute per hypermarket | Decoding is pure and in memory; one lookup on unique `(TenantId, ScaleCode)`, one on the price index; no per-scan scale call |
| Twice / parallel: two tills scan the same serial label | Unique `(TenantId, BranchId, BusinessDate, LabelSerial)`: one line, the other `409 LABEL_ALREADY_SOLD` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TScaleFormat = { Prefixes: string[]; PrefixDigits: number; ItemDigits: number; ValueDigits: number; ValueKind: "Weight" | "Price" }

export function Ean13Valid(Code: string) {
  if (!/^\d{13}$/.test(Code)) return false
  const Sum = [...Code.slice(0, 12)].reduce((S, D, I) => S + Number(D) * (I % 2 === 0 ? 1 : 3), 0)
  return (10 - (Sum % 10)) % 10 === Number(Code[12])
}

export function ParseScaleBarcode(Code: string, F: TScaleFormat) {
  if (!Ean13Valid(Code)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "check_digit" }])
  if (!F.Prefixes.includes(Code.slice(0, F.PrefixDigits))) return null
  const ItemEnd = F.PrefixDigits + F.ItemDigits
  const Value = Number(Code.slice(ItemEnd, ItemEnd + F.ValueDigits))
  if (Value <= 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Code", Code: "too_small" }])
  return { ScaleCode: Code.slice(F.PrefixDigits, ItemEnd), Value, Kind: F.ValueKind }
}

export async function ScaleLine(Tx: TTx, Ctx: TPosCtx, Code: string, F: TScaleFormat, Now: Date) {
  const Label = ParseScaleBarcode(Code, F)
  if (!Label) return null
  const [P] = await Tx.select({ Id: Products.Id, Name: Products.Name }).from(Products)
    .where(and(eq(Products.TenantId, Ctx.TenantId), eq(Products.ScaleCode, Label.ScaleCode), eq(Products.SaleUnit, "Kg"), eq(Products.IsActive, true), eq(Products.IsDeleted, false)))
  if (!P) throw new AppError("BARCODE_NOT_FOUND", 404)
  const Price = await ResolvePrice(Tx, Ctx.TenantId, Ctx.BranchId, P.Id, Now)
  const PerKg = Price.PriceMinor
  const Gross = Label.Kind === "Weight" ? (PerKg * BigInt(Label.Value) * 2n + 1000n) / 2000n : BigInt(Label.Value)
  const Grams = Label.Kind === "Weight" ? Label.Value : Number((Gross * 2000n + PerKg) / (2n * PerKg))
  if (Grams < 1 || Grams > 50_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Barcode", Code: "too_big", Params: { MaxGrams: 50_000 } }])
  return { ProductId: P.Id, NameSnapshot: P.Name, Barcode: Code, Quantity: Grams, UnitFactor: 1000, UnitPriceMinor: PerKg, ListPriceMinor: PerKg, GrossMinor: Gross, PriceSource: Label.Kind === "Price" ? "ScaleLabel" : Price.Source }
}
```

The caller adds tax with `LineAmounts`' VAT step, inserts the line and re-sums the order (`domains/retail/pos-sale-flow.md`). The stale-price flag compares `Price.EffectiveFrom` with the branch's last `ScaleSyncs.SyncedAt`.

Other stacks: the decoder is pure; port it with the same check-digit test vectors.

## Verify

- [ ] `[M]` `2101234012352` decodes to PLU 01234 and 1,235 g; changing its last digit fails the check.
- [ ] `[M]` A weight label is priced from the server price, never from digits the client sends.
- [ ] `[S]` A price label of 450.00 at 360.00/kg moves exactly 1,250 g of stock.
- [ ] `[S]` A failed scale push alerts and flags price-label lines sold afterwards.
- [ ] `[A]` A serial label scanned on two tills sells once.

## Pitfalls

- **Quantity stored as `1.235` kg** → float drift in stock and refunds → integer grams.
- **Trusting the price embedded in a weight label** → stale scale prices undercharge silently → server price.
- **Ignoring the check digit** → a misread PLU sells the wrong item → validate before decoding.
- **Price labels with 5 value digits** → expensive cuts cannot be labelled → weight labels or wider value field.

## Related

`domains/retail/pos-sale-flow.md` · `domains/retail/branch-pricing.md` · `domains/inventory/stock-ledger.md` · `domains/commerce/returns.md` · `backend/data/money.md`
