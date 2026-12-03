# Batch process recipes (formulas)

- **Situation:** process manufacturing by weight or volume: food, cosmetics, detergents, paints, chemicals, pharmaceuticals ("تركيبة", "فورميولا", "تشغيلة خلط"), scaling a 500 kg formula to a 730 kg tank, an active ingredient whose lot assay is 98.5%, weighing each ingredient against a target with a tolerance, litres vs kilograms, expected yield and evaporation loss, batch records, QA release of the batch, bulk then filling into packs.
- **Skip when:** discrete assembly counted in pieces (`domains/manufacturing/production-orders.md` with a BOM is enough); restaurant recipes consumed per dish sold (`domains/restaurants/recipes-stock.md`).
- **Decision:** a formula is a versioned, QA-approved list of ingredients per standard batch in integer base units (grams, milligrams) with at most one quantum-satis (QS) ingredient that balances the total; a process order scales it to the actual batch size with integer arithmetic (QS takes the rounding, else largest remainder), adjusts potency-tracked ingredients by the assay of the lot actually used while reducing the QS so the total stays fixed, and consumes what was actually weighed (within a tolerance, else a second person overrides), never the theoretical quantity; the output batch stays in quarantine until QA releases it. Tolerances, yield ranges, shelf life and approval roles come from the owner's QA manager; regulated-industry rules (GMP) are confirmed with the owner's regulatory adviser.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Fixed formulas by weight, scaling to batch size, consumption of actual weights |
| Standard | Approved versions, weighing tolerances, density conversions, yield ranges, QA release |
| Advanced | Potency/assay adjustment, electronic batch records with process parameters, scale integration, bulk-to-pack two-stage orders |

## Rules

### Minimum — always, never cut

- Ingredient quantities are integers in the ingredient's base unit per the formula's standard batch (`StdBatchQuantity` in grams); never percentages in floats. Percent formulas are converted once, at save, to grams per standard batch.
- Scaling to an actual batch: each non-QS ingredient = `Qty × Actual ÷ StdBatch` half-up; the QS ingredient = actual total − sum of the others; without a QS, largest remainder so ingredients sum exactly to the scaled total.
- Consumption is the weighed quantity, through `IssueAtAverage` per ingredient lot (`domains/inventory/inventory-valuation.md`), one movement per weighing line, so the actual formula used is in the stock ledger.
- Ingredient lots must be `Active` (QC-released, unexpired): quarantined or expired lots are not offered and a forced lot id → `409 OUT_OF_STOCK` (`domains/inventory/batches-expiry.md`).
- Formulas, orders and lots load through the tenant filter; a foreign id → `404`. Batch size 1 g–100,000,000 g, at most 200 ingredients → else `400 VALIDATION_FAILED`.

### Standard — adds

- Versions: `Draft → Approved → Obsolete`; one `Approved` version per product and plant; the approver is not the author → `403 SELF_APPROVAL_FORBIDDEN`; a process order can only use an `Approved` version → `409 RECIPE_NOT_APPROVED`; release snapshots the scaled lines.
- Weighing tolerance per ingredient (`TolerancePlusBps`, `ToleranceMinusBps`, default ±100 = 1%); a weight outside → `409 OUT_OF_TOLERANCE`; a supervisor other than the weigher can accept it with a reason, audited (`backend/data/audit-log.md`).
- Liquids are stored by weight; volume input converts with the lot's density as an integer (grams per litre): 100 L at 920 g/L = 92,000 g.
- Expected yield range per formula (e.g. 9,700–10,000 bps of input weight); output outside it puts the batch in quarantine and opens a deviation NCR (`domains/manufacturing/quality-control-ncr.md`).
- The output batch is received into the plant's quarantine location with its `BatchId` (`domains/manufacturing/quality-control-ncr.md`), a manufacture date (the local date the batch started, unless the owner states another rule) and an expiry = manufacture date + shelf-life months, end-of-month clamped; QA release transfers it to usable stock.
- Genealogy: every ingredient lot and the output lot are linked through the order (`domains/manufacturing/lot-traceability-recall.md`).

### Advanced — adds

- Potency: ingredients flagged `PotencyAdjusted` are written at 100% strength; the quantity weighed = `ceil(Scaled × 10,000 ÷ AssayBps)` of the lot used, and the QS is reduced by the extra; if the QS would go below zero → `409 QS_EXHAUSTED`. The assay comes from the lot's accepted QC results, never from the request.
- Electronic batch record: each step's parameters (temperature, time, mixing speed) captured against limits, signed by operator and checker; a missing signature blocks release.
- Two-stage: the bulk batch is one order; filling orders consume bulk by weight and produce packs, each pack lot linked to the bulk lot.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Formula of 500,000 g scaled to 730,000 g | Non-QS ingredients scaled half-up; QS takes the difference; lines sum to exactly 730,000 g |
| Formula without a QS ingredient scaled to an odd total | Largest remainder; sum exact; no ingredient off by more than 1 g from its exact share |
| Active needs 10,000 g at 100%, lot assay 9,850 bps | Weigh `ceil(10,000 × 10,000 ÷ 9,850)` = 10,153 g; QS reduced by 153 g; total unchanged |
| Active of 10,000 g at 100% weighed from two lots: 6,000 g of active from a 9,850 bps lot, 4,000 g from a 9,900 bps lot | Each weighing line converted by its own lot's assay: 6,092 g + 4,041 g; QS reduced by 133 g |
| Weighed 10,240 g against target 10,000 g with ±1% | `409 OUT_OF_TOLERANCE`; supervisor (not the weigher) may accept with a reason |
| Recipe still `Draft` when the order is released | `409 RECIPE_NOT_APPROVED` |
| Output 9,400 bps of input, range 9,700–10,000 | Batch received in `Quarantine`; deviation NCR opened; not sellable |
| Ingredient lot of another tenant, or quarantined, on a weighing line | `404` for the foreign lot; `409 OUT_OF_STOCK` for the quarantined one |
| Data at 100× (3,000 formulas with 150 ingredients, 400 batches/day, scale readings every second) | Scaling and potency in memory per order; only stable scale readings (the operator's confirm) become weighing lines; lines indexed `(TenantId, ProcessOrderId)` |
| Twice / parallel: two weighers confirm the same weighing line | Guarded `Pending → Weighed` update: one movement; the other gets `409 LINE_ALREADY_WEIGHED` |
| Twice / parallel: scale sends the same confirm event twice | Event id unique per tenant; the second returns the first result |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TIngredient = { VariantId: string; Quantity: number; IsQs: boolean; AssayBps?: number }

export function ScaleFormula(Lines: TIngredient[], StdBatch: number, Actual: number) {
  if (!Number.isSafeInteger(Actual) || Actual < 1 || Actual > 100_000_000 || Lines.filter((L) => L.IsQs).length > 1) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Actual", Code: "out_of_range" }])
  const Exact = Lines.map((L) => ({ L, Num: BigInt(L.Quantity) * BigInt(Actual), Den: BigInt(StdBatch) }))
  const Qs = Lines.find((L) => L.IsQs)
  if (Qs) {
    const Out = Exact.filter((E) => !E.L.IsQs).map((E) => ({ VariantId: E.L.VariantId, Quantity: Number((E.Num * 2n + E.Den) / (2n * E.Den)) }))
    const Rest = Actual - Out.reduce((S, O) => S + O.Quantity, 0)
    if (Rest < 0) throw new AppError("QS_EXHAUSTED", 409)
    return [...Out, { VariantId: Qs.VariantId, Quantity: Rest }]
  }
  const Floors = Exact.map((E) => ({ VariantId: E.L.VariantId, Quantity: Number(E.Num / E.Den), Frac: E.Num % E.Den }))
  const Scaled = BigInt(Lines.reduce((S, L) => S + L.Quantity, 0)) * BigInt(Actual)
  let Left = Number((Scaled * 2n + BigInt(StdBatch)) / (2n * BigInt(StdBatch))) - Floors.reduce((S, F) => S + F.Quantity, 0)
  for (const F of [...Floors].sort((A, B) => (B.Frac > A.Frac ? 1 : B.Frac < A.Frac ? -1 : 0))) {
    if (Left <= 0) break
    F.Quantity += 1
    Left -= 1
  }
  return Floors.map(({ VariantId, Quantity }) => ({ VariantId, Quantity }))
}

export function AdjustPotency(Scaled: { VariantId: string; Quantity: number }[], Assay: Map<string, number>, QsVariantId: string) {
  let Extra = 0
  const Out = Scaled.map((S) => {
    const Bps = Assay.get(S.VariantId)
    if (Bps === undefined || S.VariantId === QsVariantId) return S
    if (!Number.isInteger(Bps) || Bps < 1 || Bps > 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AssayBps", Code: "out_of_range" }])
    const Need = Math.ceil((S.Quantity * 10_000) / Bps)
    Extra += Need - S.Quantity
    return { VariantId: S.VariantId, Quantity: Need }
  })
  const Qs = Out.find((O) => O.VariantId === QsVariantId)
  if (!Qs || Qs.Quantity < Extra) throw new AppError("QS_EXHAUSTED", 409)
  Qs.Quantity -= Extra
  return Out
}
```

Both functions are pure, so scaling, the exact-total property and the QS reduction get unit tests with real formulas. `ScaleFormula` without a QS rounds the batch total, then hands the remaining grams to the largest fractional parts. `AdjustPotency` takes assays from the lots' accepted QC results; quantities stay well inside safe integers for batches up to 100 tonnes in grams. The weighing endpoint then compares each weight with its target and tolerance before issuing the lot.

Other stacks: process ERPs call these "formulas" or "master recipes"; keep QS balancing, assay-based adjustment and consumption of actual weights whatever the tool.

## Verify

- [ ] `[M]` Scaling any formula to any size returns lines that sum exactly to the batch weight.
- [ ] `[M]` A quarantined ingredient lot cannot be weighed into a batch.
- [ ] `[S]` A weight outside tolerance is refused unless a different user overrides with a reason.
- [ ] `[S]` A batch whose yield is outside the range is received in quarantine with an NCR.
- [ ] `[A]` Potency adjustment keeps the total weight constant and delivers the target active amount per lot.

## Pitfalls

- **Formula stored as float percentages** → scaled lines do not add up to the tank → grams per standard batch, QS balance.
- **Backflushing theoretical quantities** → actual over-dosing of expensive actives never shows → consume weighed amounts.
- **Assay typed by the operator** → potency manipulated or mistyped → from accepted QC results.
- **Batch sellable at receipt** → product shipped before QA review → quarantine until release.

## Related

`domains/manufacturing/production-orders.md` · `domains/manufacturing/quality-control-ncr.md` · `domains/manufacturing/lot-traceability-recall.md` · `domains/manufacturing/scrap-rework-byproducts.md` · `domains/inventory/batches-expiry.md` · `backend/data/units-of-measure.md` · `backend/workflows/approvals.md`
