# Crop cycles and harvest records

- **Situation:** a farm or agricultural company tracks plots (قطع / أحواض) in feddan, qirat and sahm, seasons (شتوي / صيفي / نيلي), what was planted where, fertiliser, pesticide sprays, irrigation and labour per plot, harvest quantities and yield per feddan, cost per cycle; "they harvested two days after spraying", "the harvest figure was changed after the trucks left", two crops on the same plot in the same months.
- **Skip when:** a home garden or a farm that only sells and never records field work. Weighing what leaves the farm: `domains/agriculture/weighbridge-trading.md`; animals: `domains/agriculture/livestock.md`; inputs sold on credit to outside farmers: `domains/agriculture/farmer-input-credit.md`.
- **Decision:** a crop cycle is a row per plot and season whose dates cannot overlap another live cycle on the same plot (exclusion constraint); field operations and harvest quantities are append-only rows in integer units (kilograms, square metres, sahm), a correction is a new row that points to the one it corrects with a signed delta, inputs leave the store through the stock ledger referencing the operation, and a harvest inside a pesticide's pre-harvest interval is refused unless an agronomist overrides it with a reason. Pre-harvest intervals come from dated product-label rows; units, season names and codes are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One farm, a few plots, planting and harvest dates and quantities |
| Standard | Field operations with inputs from the store, pre-harvest intervals, costs per cycle, corrections, supervisors' mobile app |
| Advanced | Export farms with traceability (GlobalG.A.P.-style records), many farms, sub-plots and intercropping, offline field app |

## Rules

### Minimum — always, never cut

- Area is an integer: `AreaSahm` for Egyptian land records (1 feddan = 24 qirat = 576 sahm; 1 qirat = 24 sahm), with square metres derived (1 feddan ≈ 4,200.83 m²) only for display; input "2 feddan 6 qirat 12 sahm" is parsed to 1,308 sahm at the edge.
- `CropCycles(Id, TenantId, FarmId, PlotId, SeasonCode, CropId, Variety, PlantedOn, ClosedOn null, Status: Planned | Planted | Harvesting | Closed | Failed | Cancelled)` with `EXCLUDE USING gist ("TenantId" WITH =, "PlotId" WITH =, daterange("PlantedOn", "ClosedOn", '[]') WITH &&) WHERE ("Status" <> 'Cancelled')` (needs `btree_gist`; `PlantedOn` is `NOT NULL`, the planned date for a `Planned` cycle; a null `ClosedOn` is open-ended). The violation is `23P01`, read from `err.cause?.code ?? err.code` (drizzle-orm 0.44+ wraps the driver error) → `409 PLOT_BUSY`; log the code and a query label, never the raw error.
- `HarvestRecords(Id, TenantId, CycleId, HarvestedOn, QuantityKg bigint, Grade, Kind: Original | Correction, CorrectsId null, Reason, RecordedBy, ClientMutationId)`; the app role has no `UPDATE` or `DELETE` on it; totals are `SUM("QuantityKg")`.
- Field operations (`FieldOperations(Id, TenantId, CycleId, Kind: Irrigation | Fertiliser | Spray | Labour | Machinery | Other, DoneOn, ProductId, QuantityBase, LabourDays, Notes)`) are append-only; inputs leave the store by `MoveStock(Reason = "Consumption", ReferenceType = "FieldOperation")` in the same transaction (`domains/inventory/stock-ledger.md`).
- Every query, UPDATE and DELETE filters `TenantId` and the user's farms; a plot or cycle id outside them → `404`. Quantities are integers within bounds (harvest 1 kg to 10,000 tonnes per record; dates not in the future, not before planting).

### Standard — adds

- Pre-harvest interval: `ProductLabelRules(ProductId, CropId, PreHarvestDays, EffectiveFrom, Source)`; a harvest on a cycle with a spray whose `DoneOn + PreHarvestDays > HarvestedOn` → `409 PHI_NOT_ELAPSED` naming the product and the first allowed date; an agronomist with `Agronomy.Override` may record it with a reason, stored on the harvest row.
- Corrections: a wrong harvest figure gets a `Correction` row with the signed delta, a reason and the corrected row's id; harvests already weighed out on a weighbridge ticket are corrected against the ticket, not by guesswork.
- Costs per cycle: inputs at their issue cost (`domains/inventory/inventory-valuation.md`), labour days from daily workers (`domains/hr/daily-part-time-workers.md`), machinery hours at a dated internal rate; cost per feddan = total ÷ area in feddan computed in integers (piasters × 576 ÷ sahm).
- Closing a cycle sets `ClosedOn` (the last harvest date by default) by a guarded transition; a later harvest on a closed cycle → `409 CYCLE_CLOSED` unless reopened with a reason.
- Field app writes offline with `ClientMutationId` (`mobile/offline-sync.md`); unique `(TenantId, ClientMutationId)` makes a re-sent record a no-op.

### Advanced — adds

- Sub-plots for intercropping: each sub-plot has its own area and its own cycles, and the sub-plot areas of a plot sum to at most the plot's area.
- Traceability: each harvest lot carries cycle, plot, sprays in the last N days and the weighbridge tickets it left on.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A winter wheat cycle on plot 7 open (no `ClosedOn`) and someone plans maize on plot 7 from 1 May | Exclusion constraint → `409 PLOT_BUSY` until the wheat cycle is closed with a date before 1 May |
| Area typed "1 فدان 12 قيراط" | 864 sahm; display shows 1 feddan 12 qirat and ≈ 6,301 m² |
| Harvest on 10 March, spray on 5 March with a 7-day interval | `409 PHI_NOT_ELAPSED { Product, AllowedFrom: "2027-03-12" }`; override only by an agronomist with a reason |
| Supervisor typed 12,000 kg instead of 1,200 | Correction row −10,800 kg with a reason; the original stays; the total is 1,200 |
| Same harvest record re-sent by the offline app | Unique `(TenantId, ClientMutationId)`: one row |
| Fertiliser issued for an operation but the store has less | `409 OUT_OF_STOCK` from the stock ledger; the operation row rolls back too |
| Harvest of 200,000 tonnes in one record (typo) | `400 VALIDATION_FAILED` on `QuantityKg` |
| User of farm A posts a harvest for a cycle of farm B or another tenant | `404 CYCLE_NOT_FOUND` |
| Data at 100×: 5,000 plots, 10 years, 3M operations | Index `(TenantId, CycleId, DoneOn)` on operations and harvests; cycle costs as one `GROUP BY` per cycle; season reports per date range of at most 366 days |
| Twice / parallel: two supervisors record the same truckload from two phones | Two rows if their mutation ids differ; the weighbridge reconciliation flags harvest above weighed-out quantity for review |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ParseArea(Feddan: number, Qirat: number, Sahm: number) {
  const Ok = [Feddan, Qirat, Sahm].every((N) => Number.isInteger(N) && N >= 0) && Qirat < 24 && Sahm < 24 && Feddan <= 100_000
  if (!Ok) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Area", Code: "invalid" }])
  return Feddan * 576 + Qirat * 24 + Sahm
}

export const AreaSqm = (Sahm: number) => Math.round((Sahm * 420_083) / 57_600)

export async function RecordHarvest(Ctx: TCtx, In: { CycleId: string; HarvestedOn: string; QuantityKg: bigint; Grade: string; ClientMutationId: string; OverrideReason?: string }) {
  if (In.QuantityKg < 1n || In.QuantityKg > 10_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "QuantityKg", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Cycle] = await Tx.select({ Id: CropCycles.Id, CropId: CropCycles.CropId, PlantedOn: CropCycles.PlantedOn }).from(CropCycles)
      .where(and(eq(CropCycles.TenantId, Ctx.TenantId), eq(CropCycles.Id, In.CycleId), inArray(CropCycles.FarmId, Ctx.BranchIds), inArray(CropCycles.Status, ["Planted", "Harvesting"]))).for("update")
    if (!Cycle) throw new AppError("CYCLE_NOT_FOUND", 404)
    if (In.HarvestedOn < Cycle.PlantedOn) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "HarvestedOn", Code: "before_planting" }])
    const [Blocking] = await Tx.execute<{ ProductId: string; AllowedFrom: string }>(sql`
      SELECT O."ProductId", (O."DoneOn" + R."PreHarvestDays")::text AS "AllowedFrom"
      FROM "FieldOperations" O
      JOIN LATERAL (SELECT "PreHarvestDays" FROM "ProductLabelRules" L WHERE L."TenantId" = O."TenantId" AND L."ProductId" = O."ProductId" AND L."CropId" = ${Cycle.CropId} AND L."EffectiveFrom" <= O."DoneOn" ORDER BY L."EffectiveFrom" DESC LIMIT 1) R ON true
      WHERE O."TenantId" = ${Ctx.TenantId} AND O."CycleId" = ${In.CycleId} AND O."Kind" = 'Spray' AND O."DoneOn" + R."PreHarvestDays" > ${In.HarvestedOn}::date
      ORDER BY 2 DESC LIMIT 1`)
    if (Blocking && !(In.OverrideReason && Ctx.Can("Agronomy.Override"))) throw new AppError("PHI_NOT_ELAPSED", 409, Blocking)
    const [Row] = await Tx.insert(HarvestRecords).values({ TenantId: Ctx.TenantId, CycleId: In.CycleId, HarvestedOn: In.HarvestedOn, QuantityKg: In.QuantityKg, Grade: In.Grade, Kind: "Original", Reason: Blocking ? In.OverrideReason : null, RecordedBy: Ctx.UserId, ClientMutationId: In.ClientMutationId })
      .onConflictDoNothing().returning()
    await Tx.update(CropCycles).set({ Status: "Harvesting" }).where(and(eq(CropCycles.TenantId, Ctx.TenantId), eq(CropCycles.Id, In.CycleId), eq(CropCycles.Status, "Planted")))
    return Row ?? null
  })
}
```

`Ctx.BranchIds` holds the user's farm ids here. `ProductLabelRules` is a tenant table like the others. A `null` return means the mutation was already recorded; the route answers with the stored row. A spray with no label row for the crop does not block, so the label table must be filled for every pesticide in the store (a data-quality check lists products without rows). `AreaSqm(576)` is 4,201 m²; the area of record stays in sahm.

Other stacks: the same exclusion constraint and append-only tables; farm-management SaaS exports can be imported as `Original` rows.

## Verify

- [ ] `[M]` Two overlapping live cycles on one plot are refused by the database.
- [ ] `[M]` The app role cannot update or delete a harvest row; a correction leaves both rows.
- [ ] `[S]` A harvest inside the interval is refused with the first allowed date; an agronomist override stores the reason.
- [ ] `[S]` `ParseArea(2, 6, 12)` is 1,308; a qirat of 24 is rejected.
- [ ] `[A]` A harvest lot traces to its sprays and weighbridge tickets.

## Pitfalls

- **Area as a float of feddans** → 0.1 + 0.2 feddan errors in yield and rent → integer sahm.
- **Editing harvest figures** → no trail when sales and harvest disagree → correction rows.
- **Interval checked only in the app** → produce with residues sold → check in the harvest transaction.

## Related

`domains/agriculture/weighbridge-trading.md` · `domains/agriculture/livestock.md` · `domains/inventory/stock-ledger.md` · `backend/data/units-of-measure.md` · `backend/data/effective-dating.md` · `mobile/offline-sync.md`
