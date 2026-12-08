# Scrap, rework, by-products and co-products

- **Situation:** "هالك", "فاقد التصنيع", normal vs abnormal scrap, scrap that is sold (metal offcuts, plastic regrind), defective units sent back for rework ("اعادة تشغيل"), units reworked again and again, by-products (bran from milling, molasses from sugar, sawdust), co-products from one process (cream and skim milk, several cuts from one carcass), "how do we split the cost between the outputs?".
- **Skip when:** the process has one output and losses are simply absorbed into its cost with no reporting (production costing alone covers it); damaged or expired goods already in the warehouse are a write-off (`domains/inventory/scrap-write-offs.md`), not production scrap.
- **Decision:** scrap is reported at the operation where it happens with a reason; scrap up to the planned rate is normal and stays in the good units' cost, scrap above it is abnormal and leaves WIP to `ScrapLoss` at the planned cost accumulated up to that operation; sellable scrap and by-products enter stock at a dated net realisable value that is credited to WIP; co-products share the remaining joint cost by fixed basis-point keys that sum to 10,000, with the rounding remainder on the main product; rework is tracked as its own quantity and cost, never as extra good output. Planned scrap rates, NRV prices, allocation keys and rework limits the owner or the accountant states win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Scrap counts with reasons; all scrap absorbed into cost |
| Standard | Normal vs abnormal split, sellable scrap and by-products at NRV, rework operations |
| Advanced | Co-products with joint-cost keys, rework orders with their own cost, scrap analysis by reason and machine |

## Rules

### Minimum — always, never cut

- Scrap is reported on the operation confirmation with a `ScrapReasonCode` from the tenant's list (`domains/manufacturing/shop-floor-tracking.md`); a quantity without a reason → `400 VALIDATION_FAILED`.
- Scrapped units are units: they consume material like good ones (backflush counts good + scrap, `domains/manufacturing/production-orders.md`) and never appear in finished stock.
- Every output, by-product and recovered scrap enters stock through `ReceiveAtCost` with `Reason = 'Production'` and the receipt as reference; values are integers in minor units.
- Ids load through the tenant filter; a scrap code, by-product or order of another tenant → `404`.

### Standard — adds

- Planned scrap rate per operation (`ScrapBps` on the routing operation) and per component (`ScrapBps` on the BOM line, turned into the order line's `PlannedScrap` at release); expected scrap for an order is computed at release and stored.
- Abnormal scrap = actual scrap − expected scrap for the quantity started at that operation, never negative; its cost = abnormal units × planned cumulative unit cost through that operation, posted `ScrapLoss` / `WorkInProgress` (`domains/manufacturing/production-costing.md`) when the order closes, once.
- Sellable scrap and by-products: a dated `NrvPrices(VariantId, ValidFrom, ValidTo, NrvPerUnitMinor)` table (`backend/data/effective-dating.md`); receipt value = quantity × NRV on the receipt's local date, credited to WIP. A missing price → `409 NRV_PRICE_MISSING`; no receipt at zero value silently.
- The NRV credit is capped at the order's WIP balance; when NRV would make the main product's cost negative, the excess goes to `ProductionVariance` and the order is flagged for the accountant.
- Rework on the same order: units failing at an operation are reported as `ReworkQuantity` (not scrap, not good); a rework confirmation moves them back to good at that operation; good count rises once per unit; rework minutes are costed like other time but tagged `Rework` for reporting.
- A rework loop limit per lot or unit (default 2); the third attempt → `409 REWORK_LIMIT`, the unit must be scrapped or sent to NCR disposition (`domains/manufacturing/quality-control-ncr.md`).

### Advanced — adds

- Co-products: `ProductionOrderOutputs(VariantId, Kind: Main | CoProduct | ByProduct, ShareBps)` snapshotted at release; co-product shares sum to exactly 10,000 → else `400 VALIDATION_FAILED`.
- Joint cost to allocate = WIP after by-product credits; each co-product takes `Joint × ShareBps ÷ 10,000` floored, the main product takes the remainder, so parts sum exactly.
- Rework orders: a defective item (its own variant or lot status) is issued to a rework order that produces the good item; the rework order's cost above the item's original cost settles to variance, so standard cost is not inflated by repairs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Planned scrap 2% at op 20, 1,000 started, 50 scrapped | Expected 20; abnormal 30 × planned cumulative cost through op 20 → `ScrapLoss` at close |
| Actual scrap 10 when 20 were expected | Abnormal 0, never negative; the saving shows in the order's variance |
| 40 kg of aluminium offcuts recovered, NRV 85.00/kg on that date | Scrap item +40 kg at 3,400.00; WIP credited 3,400.00 |
| By-product with no NRV row for the receipt date | `409 NRV_PRICE_MISSING`; nothing received |
| By-product credit 12,000.00 on an order whose WIP is 10,000.00 | By-product stock at 12,000.00; WIP credited 10,000.00 (to zero), 2,000.00 credited to `ProductionVariance`; main output at zero cost, order flagged |
| Co-product keys 6,000 + 3,000 bps | `400 VALIDATION_FAILED`: shares must sum to 10,000 |
| Joint cost 1,000.01 split 3,333 / 3,333 / 3,334 bps (main last) | 333.30 + 333.30 + 333.41 = 1,000.01 exactly |
| A unit reworked twice fails again | `409 REWORK_LIMIT`; scrap it or open an NCR |
| Reworked units confirmed as good, then counted again at the final receipt | Good count at the operation rose once per unit; the receipt cap (`OVER_COMPLETION`) blocks double counting |
| Scrap reason code or by-product variant of another tenant | `404`; nothing saved |
| Data at 100× (2 million scrap confirmations a year, scrap Pareto by reason and machine) | Nightly rollup into `(TenantId, WorkCentreId, ReasonCode, ShiftDate)` totals; the report reads the rollup, never raw confirmations |
| Twice / parallel: by-product receipt retried after a timeout | The receipt's `(TenantId, IdempotencyKey)` returns the stored receipt before any movement; a movement re-sent anyway hits the movement unique key `(TenantId, 'ProductionReceipt', ReceiptId, Variant, Branch, 'Production')` → `409 MOVEMENT_CONFLICT`, rolled back; one NRV credit |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TOutput = { VariantId: string; Quantity: number; Kind: "Main" | "CoProduct" | "ByProduct"; ShareBps: number; NrvPerUnitMinor?: bigint }

export function AllocateJointCost(WipMinor: bigint, Outputs: TOutput[]) {
  const Shares = Outputs.filter((O) => O.Kind !== "ByProduct")
  if (Shares.filter((O) => O.Kind === "Main").length !== 1 || Shares.reduce((S, O) => S + O.ShareBps, 0) !== 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Outputs", Code: "shares_must_sum_10000" }])
  const Result = new Map<string, bigint>()
  let Credit = 0n
  for (const O of Outputs.filter((O) => O.Kind === "ByProduct")) {
    if (O.NrvPerUnitMinor === undefined) throw new AppError("NRV_PRICE_MISSING", 409, { VariantId: O.VariantId })
    const Value = O.NrvPerUnitMinor * BigInt(O.Quantity)
    Result.set(O.VariantId, Value)
    Credit += Value
  }
  const Excess = Credit > WipMinor ? Credit - WipMinor : 0n
  const Joint = WipMinor - Credit + Excess
  let Given = 0n
  for (const O of Shares.filter((O) => O.Kind === "CoProduct")) {
    const Part = O.Quantity > 0 ? (Joint * BigInt(O.ShareBps)) / 10_000n : 0n
    Result.set(O.VariantId, Part)
    Given += Part
  }
  Result.set(Shares.find((O) => O.Kind === "Main")!.VariantId, Joint - Given)
  return { Result, ExcessToVariance: Excess }
}

export async function ReceiveOutputs(Tx: TTx, Ctx: TCtx, Order: { BranchId: string }, ReceiptId: string, Outputs: TOutput[], WipMinor: bigint) {
  const { Result, ExcessToVariance } = AllocateJointCost(WipMinor, Outputs)
  for (const O of [...Outputs].sort((A, B) => A.VariantId.localeCompare(B.VariantId))) {
    if (O.Quantity === 0) continue
    await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: Order.BranchId, VariantId: O.VariantId, Quantity: O.Quantity, TotalCostMinor: Result.get(O.VariantId)!, Reason: "Production", ReferenceType: "ProductionReceipt", ReferenceId: ReceiptId, UserId: Ctx.UserId })
  }
  return ExcessToVariance
}
```

A co-product order receives all its outputs in one final receipt with `WipMinor` = the order's WIP balance read under the order row lock, which takes WIP to zero; a co-product with zero output gets no share, so the main product absorbs it. `AllocateJointCost` is pure, so the 10,000-bps rule, the NRV cap and the exact-sum property each get a unit test. When by-products exceed WIP the main and co-products share zero joint cost, and the excess is returned for the `ProductionVariance` line of the same journal. Outputs are received in variant-id order so two receipts lock levels rows in the same order. Quantities are validated at the edge (integers 0–10,000,000); NRV comes from the dated table, never from the request body.

Other stacks: ERPs model by-products as negative BOM lines; the valuation rule (NRV credit, capped, joint cost by key) is the part to keep.

## Verify

- [ ] `[M]` Scrap without a reason code is refused; scrapped units never reach finished stock.
- [ ] `[S]` Abnormal scrap is never negative and is posted once per order at close.
- [ ] `[S]` A by-product with no NRV for its date blocks the receipt.
- [ ] `[A]` Co-product costs plus by-product values plus variance equal the WIP balance exactly for 1,000 random splits.

## Pitfalls

- **All scrap absorbed forever** → a machine scrapping 8% looks the same as one at 2% → split normal and abnormal.
- **By-product received at zero** → stock with no value, main product overcosted → NRV credit.
- **Rework counted as new good output** → yield above 100% and duplicate stock → rework quantity moves back to good once.
- **Co-product split by percentages in floats** → piastres lost or created → basis points, remainder on the main product.

## Related

`domains/manufacturing/production-costing.md` · `domains/manufacturing/shop-floor-tracking.md` · `domains/manufacturing/quality-control-ncr.md` · `domains/manufacturing/batch-process-recipes.md` · `domains/inventory/inventory-valuation.md` · `backend/data/effective-dating.md` · `backend/data/money.md`
