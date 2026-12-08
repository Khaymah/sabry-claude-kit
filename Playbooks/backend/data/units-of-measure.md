# Units of measure

- **Situation:** buying in cartons and selling in pieces, selling by weight (kilo, gram) or length (metre), "1.5 kg", price per kilo, stock that shows 0.30000000000000004, a supplier changed the carton from 24 to 20, cheese or meat sold by the piece but priced by weight, "كرتونة فيها كام قطعة", stock reports in cartons plus pieces.
- **Skip when:** every product is counted in whole pieces and bought and sold in pieces only. Receiving purchase units specifically: `domains/inventory/purchase-orders-receiving.md`; lab or medical units (mg/dL vs mmol/L): `domains/healthcare/lab-results.md`.
- **Decision:** every quantity is stored as an integer count of the product's base unit (the smallest unit it is tracked in: piece, gram, millilitre, centimetre), chosen when the product is created and fixed once stock has moved; other units are rows with an integer factor to the base unit; every document line stores the unit it was entered in, the quantity in that unit and the factor used, so a later factor change never rewrites the past. Unit codes and allowed decimals are defaults when the project has its own; integers in base units and the stored factor are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Products sold by weight or volume, or bought in packs: integer base units |
| Standard | Several units per product (piece, pack, carton), unit on every line, factor changes |
| Advanced | Catch weight (priced by weight, counted by piece), unit codes for e-invoicing and integrations |

## Rules

### Minimum — always, never cut

- Quantities are `bigint` (or `integer` with a stated maximum) in base units; never `real`, `double` or JS float arithmetic. 1.25 kg of a gram-based product is `1250`.
- Input is a decimal string parsed at the edge to base units with the unit's allowed decimals (kg: 3, metre: 2, piece: 0); a value that does not land on a whole base unit (`"0.0005"` kg, `"2.5"` pieces) is `400 VALIDATION_FAILED`, never rounded silently.
- Stock, reservations and movements are always in base units (`domains/inventory/stock-ledger.md`); display converts at the end.
- A product's base unit cannot change once it has a stock movement or a document line (`409 BASE_UNIT_LOCKED`); a real change is a new product with a transfer.

### Standard — adds

- `ProductUnits(TenantId, ProductId, UnitCode, FactorToBase bigint, Decimals, IsPurchase, IsSale)`, unique `(TenantId, ProductId, UnitCode)`, `CHECK ("FactorToBase" > 0)`; the base unit is a row with factor 1. Physical units of one dimension (g/kg, ml/l, cm/m) use fixed factors; packs (carton, box, dozen) are per product.
- Lines store `UnitCode`, `QuantityInUnit` (scaled integer, as entered), `Scale` (`10^Decimals` of that unit, a `bigint`), `FactorToBase` and `QuantityBase`, with `CHECK ("QuantityInUnit" * "FactorToBase" = "QuantityBase" * "Scale")`: integers only, so the line proves its own conversion.
- Prices state their unit (`PriceMinor` per `PriceUnitCode`): line total = `QuantityBase × PriceMinor ÷ PriceUnitFactor`, rounded once half-up (`backend/data/money.md`). 1,250 g at 180.00 EGP/kg = 1250 × 18000 ÷ 1000 = 22,500 piasters.
- A factor change (carton 24 → 20) is a new unit row or a dated factor (`backend/data/effective-dating.md`); open purchase orders keep the factor on their lines.
- Conversion between dimensions (pieces ↔ kg) is never a factor: only catch-weight products record both.
- Reports show stock in a chosen unit with the remainder (`3 كرتونة + 5 قطعة`), computed by integer division of base units.

### Advanced — adds

- Catch weight: lines carry `Pieces` and `WeightGrams` measured at packing; price is per kg on `WeightGrams`; stock tracks both, and counts reconcile pieces and weight separately.
- Unit codes map to the code list an integration or the e-invoice system requires (UN/ECE Recommendation 20 style codes such as `KGM`, `C62`); confirm the exact list with the e-invoice spec (`domains/accounting/e-invoice-egypt.md`).
- Arabic and English unit names per tenant (`كيلو`, `علبة`, `كرتونة`) for documents (`backend/data/i18n-content.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Sell `"1.5"` kg of a gram-based product | `QuantityBase = 1500`; stock decreases by 1500 |
| Sell `"1.2345"` kg (4 decimals, base gram) | `400 VALIDATION_FAILED`, `Details: [{ Field: "Quantity", Code: "too_precise", Params: { MaxDecimals: 3 } }]` |
| Sell `"2.5"` cartons of 24 | 60 base pieces is whole, but cartons allow 0 decimals by default → `400`; a tenant that sells half cartons sets decimals 1 on that unit |
| `"١٫٥"` kg typed with Arabic-Indic digits | Normalised at the edge like money input → 1500 g |
| Unit `CARTON` not defined for this product | `400 UNIT_NOT_ALLOWED` naming the product and the unit |
| Supplier changes carton to 20; a PO of 10 cartons at 24 is half received | Remaining lines receive at 24 (stored factor); new POs use the new unit row; stock math never mixes them |
| 333 g at 180.00 EGP/kg | 333 × 18000 ÷ 1000 = 5,994 piasters exactly; 337 g → 6,066; a non-exact result is rounded half-up once per line |
| Quantity `"99999999999"` kg, or `"5000000"` kg on a gram product | `400`: more than 9 integer digits, or more than 10^9 base units; the edge caps quantities so `QuantityBase × PriceMinor` stays inside `bigint` (≤ 10^9 base units at prices ≤ 10^9 minor units) |
| Unit id of another tenant's product unit in a line | Looked up by `(TenantId, ProductId, UnitCode)` → `400 UNIT_NOT_ALLOWED`; never another tenant's factor |
| Data at 100×: stock report for 200k products in cartons plus pieces | One query returns base quantities and the display unit's factor joined by `(TenantId, ProductId, UnitCode)`; division happens per row in SQL or the stream, never a query per product |
| Twice / parallel: two cashiers each sell 700 g from a block with 1,000 g on hand | The first guarded decrement (`"StockLevels"."Quantity" >= 700`, base units) leaves 300 g; the second matches no row → `409 OUT_OF_STOCK` (`domains/inventory/stock-ledger.md`) |

## Example — Standard, Bun + Drizzle

```ts
const ARABIC_DIGITS = /[٠-٩]/g

export async function ToBaseQuantity(TenantId: string, ProductId: string, UnitCode: string, Input: string) {
  const [Unit] = await db.select({ Factor: ProductUnits.FactorToBase, Decimals: ProductUnits.Decimals, IsSale: ProductUnits.IsSale })
    .from(ProductUnits)
    .where(and(eq(ProductUnits.TenantId, TenantId), eq(ProductUnits.ProductId, ProductId), eq(ProductUnits.UnitCode, UnitCode)))
    .limit(1)
  if (!Unit?.IsSale) throw new AppError("UNIT_NOT_ALLOWED", 400, { ProductId, UnitCode })
  const Clean = Input.trim().replace(ARABIC_DIGITS, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/٫/g, ".")
  const Match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(Clean)
  if (!Match) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "invalid" }])
  const Fraction = Match[2] ?? ""
  if (Fraction.length > Unit.Decimals) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "too_precise", Params: { MaxDecimals: Unit.Decimals } }])
  const Scale = 10n ** BigInt(Unit.Decimals)
  const InUnitScaled = BigInt(Match[1] + Fraction.padEnd(Unit.Decimals, "0"))
  const Numerator = InUnitScaled * Unit.Factor
  if (InUnitScaled === 0n || Numerator % Scale !== 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "not_whole_base_unit" }])
  if (Numerator / Scale > 1_000_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "too_big", Params: { MaxBase: "1000000000" } }])
  return { UnitCode, QuantityInUnit: InUnitScaled, Scale, FactorToBase: Unit.Factor, QuantityBase: Numerator / Scale }
}

export const LineTotalMinor = (QuantityBase: bigint, PriceMinor: bigint, PriceUnitFactor: bigint) =>
  (QuantityBase * PriceMinor * 2n + PriceUnitFactor) / (PriceUnitFactor * 2n)
```

`FactorToBase` is read as `bigint` (`mode: "bigint"`); `Decimals` is a small integer per unit row (`CHECK ("Decimals" BETWEEN 0 AND 6)`). A kilogram row on a gram product has factor 1000 and 3 decimals, so `"1.25"` → 1250 scaled → 1250 × 1000 ÷ 1000 = 1250 g. `LineTotalMinor` rounds half-up on non-negative values with integers only. The product is loaded with the tenant filter before this runs.

Other stacks: ERPNext and Odoo model the same thing (`UOM` + conversion factor per item, factor stored on the line); keep their stored factor rather than recomputing.

## Verify

- [ ] `[M]` No quantity column of type `real`, `double precision` or unscaled `numeric`; no `parseFloat` on quantities.
- [ ] `[M]` `"1.5"` kg on a gram product stores 1500; `"1.2345"` is rejected.
- [ ] `[S]` Changing a carton factor leaves existing lines' `QuantityBase` and totals unchanged.
- [ ] `[S]` 1,250 g at 180.00/kg totals 22,500 piasters.
- [ ] `[A]` A catch-weight line stores pieces and grams and prices on grams.

## Pitfalls

- **Quantities as floats** → `0.1 + 0.2` kg in stock, counts never reconcile → integer base units.
- **Recomputing old lines from the current factor** → past documents and stock history change → factor stored on the line.
- **Converting kg ↔ pieces with an average weight** → stock drifts silently → catch weight with both values recorded.

## Related

`backend/data/money.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/purchase-orders-receiving.md` · `backend/data/effective-dating.md` · `domains/accounting/e-invoice-egypt.md`
