# Selling strips and boxes

- **Situation:** selling a strip from a box (بيع بالشريط), a single ampoule from a pack of three, the strip price when the box price does not divide evenly, the customer buys one box and one extra strip, "the stock shows 7 strips, how many boxes is that?", a box that must not be split, a strip returned by the customer, two boxes on the shelf with different printed prices.
- **Skip when:** the pharmacy sells whole packs only; carton-and-piece stocked as two separate variants (`domains/inventory/pack-unit-conversions.md`).
- **Decision:** the drug has one stock in its base unit (tablet, ampoule, sachet) as `domains/healthcare/medical-inventory.md` and `backend/data/units-of-measure.md` define; the box and the strip are `ProductUnits` rows with integer `BaseQty`, and a sale quantity in base units is priced as whole boxes at the box price plus the remaining strips at a strip price derived once from the box price with the tenant's stored rounding rule, never more than a box for less than a box. Whether a product may be split, the smallest sellable unit and the rounding rule come from the client's pharmacist and owner; codes and names are defaults when the project has none, while integer base units and box-first pricing are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Boxes and strips sold from one stock, strip price derived from the box price |
| Standard | Several unit sizes, per-batch printed prices, split rules per product, stock shown in boxes plus strips |
| Advanced | Insurance contracts that pay by strip or by pack, dispensing labels for cut strips, unit-dose packaging for wards |

## Rules

### Minimum — always, never cut

- Stock, movements and reservations are integers in base units only; the box and the strip are display and entry units (`ProductUnits(ProductId, UnitCode, BaseQty, IsSellable)`, box `BaseQty` a whole multiple of the strip's), checked when the unit rows are saved → else `400 VALIDATION_FAILED`.
- `CanSplit` and `MinSellUnit` per product are set by the pharmacist; selling below them → `409 PACK_NOT_SPLITTABLE` (the code `domains/healthcare/medical-inventory.md` uses). A quantity that is not a whole number of the smallest sellable unit → `400 VALIDATION_FAILED`.
- Price per base quantity = `floor(Q ÷ BoxBase) × BoxPrice + min(RestStrips × StripPrice, BoxPrice)`; `StripPrice` = `BoxPrice ÷ StripsPerBox` rounded once by `SubUnitRounding` (`Up`, `HalfUp`, `Down`), a dated `LegalRules` row per tenant because strip pricing may be regulated (confirm with the owner's pharmacist/lawyer). Never multiply strips by a float price.
- Several lines of the same product in one basket are merged into one base quantity before pricing, so three separate strips of a 3-strip box cost the box price.
- The till sends the unit code and a quantity in that unit; the server converts with the stored `BaseQty`, never a factor from the client. Quantities 1–1,000 per unit; unit codes from the product's rows only.
- Every price and stock lookup filters by `TenantId` and branch; another tenant's product or unit id → `404`.

### Standard — adds

- The box price is the batch's printed price or the current public price per the dated `LegalRules` row `PackPriceRule` (`domains/pharmacy/drug-catalog-substitutes.md`, confirm with the owner's pharmacist/lawyer); when FEFO picks two batches with different box prices, each pick is priced separately with this rule, and the receipt shows two lines.
- Stock screens show `2 علبة + 1 شريط` from base units by integer division; reorder and counts work in base units (`domains/inventory/stock-counts.md` counts loose strips too).
- Returns of loose strips are refused by default (`409 RETURN_NOT_ALLOWED`); whole sealed boxes follow the dispensing return policy (`domains/pharmacy/dispensing.md`).
- A price change of the box re-derives the strip price from the next sale on; past lines keep their stored unit, quantity, factor and price.

### Advanced — adds

- Insurance contracts that reimburse by pack only: a strip on an insured line is priced self-pay or rounded to the pack by the contract rule (`domains/pharmacy/insurance-copay.md`).
- Cut strips get a dispensing label with batch and expiry, because the printed expiry may be on the cut-off part; the label text is the pharmacist's template.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Box of 30 tablets (3 strips of 10) at 45.00; customer buys 2 strips | 20 base units; 0 boxes + 2 strips × 15.00 = 30.00 |
| Box 33.50, 3 strips, rounding `HalfUp` | Strip 11.17; 1 strip 11.17; 3 strips in one basket = one box = 33.50, never 33.51 |
| Same box, rounding `Down` | Strip 11.16; 2 strips 22.32 |
| One box and one strip scanned as two lines | Merged to 40 base units; priced 1 box + 1 strip |
| Product with `CanSplit = false`, strip requested | `409 PACK_NOT_SPLITTABLE`; the box can still be sold |
| 15 tablets requested with strips of 10 and `MinSellUnit = Strip` | `400 VALIDATION_FAILED` with `Params: { Step: 10 }` |
| Box unit saved with `BaseQty` 28 and strip `BaseQty` 10 | `400 VALIDATION_FAILED`; 28 is not a multiple of 10 |
| Two batches on the shelf, 3-strip boxes, old box price 40.00 and new 48.00, `PackPriceRule = Printed`, `HalfUp`; customer buys 2 strips, one left in the old batch | One strip at 13.33 (from 40.00), one at 16.00 (from 48.00); two receipt lines, total 29.33 |
| Customer returns one loose strip | `409 RETURN_NOT_ALLOWED` unless the pharmacist's policy allows it |
| Unit id or product id of another tenant in the basket request | `404`; nothing priced |
| Data at 100×: 300 tills, 50 scans per minute each | Units and price cached per product per request; pricing is pure integer math; one guarded decrement per batch at close (`domains/retail/pos-sale-flow.md`) |
| Twice / parallel: two tills sell the last 2 strips at once | The guarded base-unit decrement lets one pass; the other gets `409 OUT_OF_STOCK` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRounding = "Up" | "HalfUp" | "Down"

const DivideRounded = (A: bigint, B: bigint, Rule: TRounding) =>
  Rule === "Down" ? A / B : Rule === "Up" ? (A + B - 1n) / B : (A * 2n + B) / (B * 2n)

export function PriceBaseQuantity(Q: number, U: { BoxBase: number; StripBase: number; BoxPriceMinor: bigint; Rounding: TRounding; CanSplit: boolean; MinSellBase: number }) {
  if (!Number.isSafeInteger(Q) || Q <= 0 || Q > 100_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  if (U.BoxBase <= 0 || U.StripBase <= 0 || U.BoxBase % U.StripBase !== 0 || U.BoxPriceMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Units", Code: "invalid" }])
  if (!U.CanSplit && Q % U.BoxBase !== 0) throw new AppError("PACK_NOT_SPLITTABLE", 409)
  if (Q % U.MinSellBase !== 0 || Q % U.StripBase !== 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "step", Params: { Step: Math.max(U.MinSellBase, U.StripBase) } }])
  const Boxes = BigInt(Math.floor(Q / U.BoxBase))
  const RestStrips = BigInt((Q % U.BoxBase) / U.StripBase)
  const StripPrice = DivideRounded(U.BoxPriceMinor, BigInt(U.BoxBase / U.StripBase), U.Rounding)
  const RestPrice = RestStrips * StripPrice < U.BoxPriceMinor ? RestStrips * StripPrice : U.BoxPriceMinor
  return { TotalMinor: Boxes * U.BoxPriceMinor + RestPrice, Boxes: Number(Boxes), Strips: Number(RestStrips), StripPriceMinor: StripPrice }
}
```

The caller merges basket lines per product, runs FEFO (`PickFefo`), and calls this once per picked batch with that batch's box price. Typechecked with TypeScript 5.9 and run on the first four edge rows (45.00 → 30.00; 33.50 → 11.17 and 33.50 for three; `Down` → 22.32).

Other stacks: the same integer decomposition; a decimal type only if the project already stores prices that way.

## Verify

- [ ] `[M]` Three strips of a 3-strip box in one basket cost exactly the box price under every rounding rule.
- [ ] `[M]` Stock never holds a fraction; selling 1 strip moves exactly `StripBase` units.
- [ ] `[S]` A non-splittable product refuses a strip with 409 and still sells the box.
- [ ] `[S]` Two batches with different printed prices produce two receipt lines.
- [ ] `[A]` An insured strip on a pack-only contract prices per the contract rule.

## Pitfalls

- **Strips as a separate stocked product** → staff "open" boxes by hand and counts drift → one stock in base units.
- **Strip price × strips for a full box** → customer overcharged a few piasters on every box bought strip by strip → box-first decomposition.
- **Strip price stored with decimals from `box ÷ 3`** → `11.1666…` in totals → round once to piasters by the stored rule.
- **Price taken from the product while batches differ** → old-price boxes sold at the new price without a decision → price per picked batch.

## Related

`domains/healthcare/medical-inventory.md` · `backend/data/units-of-measure.md` · `domains/inventory/pack-unit-conversions.md` · `domains/pharmacy/drug-catalog-substitutes.md` · `domains/retail/pos-sale-flow.md` · `backend/data/money.md`
