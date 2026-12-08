# Weighbridge tickets and crop trading

- **Situation:** a grain collection centre, mill, sugar or cotton buyer, feed factory or farm weighs trucks on a weighbridge (البسكول / الميزان البسكول): loaded in, empty out, net weight, moisture and impurity deductions (خصم رطوبة / شوائب), price per tonne or per ardeb (أردب), the farmer's or trader's statement; "the operator typed the weight", "the same truck came twice with one load", "the tare was taken from another truck", a ticket edited after payment.
- **Skip when:** small retail scales at a counter (`integrations/scales-barcode-scanners.md`); a farm's own harvest records with no truck weighing (`domains/agriculture/crop-cycles.md`).
- **Decision:** a weighbridge ticket is numbered per scale and Cairo day at the first weighing and holds two weighings that each reference a stable `ScaleReadings` row captured from the indicator (manual entry only with a supervisor's approval and a reason), net = gross − tare in integer kilograms, quality deductions from lab results by dated rule rows, and price from a dated price row per commodity; a completed ticket is never edited: a correction voids it with a reason and approval and issues a new ticket that references it, and a settled ticket cannot be voided without reversing its settlement. Conversion factors, deduction rules and tolerances are dated rows the owner's buyers and contracts confirm; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One weighbridge, tickets typed from the indicator display, a printed ticket |
| Standard | Indicator connected through a scale agent, quality deductions, prices, farmer statements and settlements |
| Advanced | Several sites and scales, cameras and plate reading, tare history per truck, anomaly alerts, government procurement season reporting |

## Rules

### Minimum — always, never cut

- `WeighTickets(Id, TenantId, SiteId, ScaleId, ServiceDay, Number, Direction: Purchase | Sale, PartyId, VehiclePlate, Commodity, FirstReadingId, FirstKg, FirstAt, SecondReadingId, SecondKg, SecondAt, GrossKg, TareKg, NetKg, Status: Open | Completed | Settled | Voided, ReplacesTicketId null, VoidReason, VoidApprovedBy, Version)`; weights are `bigint` kilograms; unique `(TenantId, ScaleId, ServiceDay, Number)`.
- The number is `NextNumber(Tx, TenantId, "Weigh:<ScaleId>:<ServiceDay>", Year)` at the first weighing, `ServiceDay` the Cairo date (`backend/data/ids-and-numbers.md`).
- `ScaleReadings(Id, TenantId, ScaleId, WeightKg, Stable, ReadAt, Plate, Source: Indicator | Manual, ApprovedBy)` are inserted by the site's scale agent; a weighing uses a reading of the same scale, `Stable = true`, at most 60 seconds old and not used before: each use inserts `ReadingUses(TenantId, ReadingId, TicketId)` with primary key `(TenantId, ReadingId)` → else `409 READING_NOT_USABLE`.
- `Manual` readings need `Weighbridge.ApproveManual` by someone other than the operator and a reason; they are flagged on the ticket and in the daily report.
- Completing: `GrossKg = max(first, second)`, `TareKg = min(…)`, `NetKg = GrossKg − TareKg > 0`, and for a purchase the first weighing must be the heavier (loaded in, empty out) → else `409 INVALID_WEIGHT`. The plate on the second weighing must equal the first → else `409 VEHICLE_MISMATCH`.
- Completed, settled and voided tickets are never updated except by the guarded status transitions below; the app role cannot change weight columns after `Completed` (column-level grant or trigger).
- Every query filters `TenantId` and the user's sites; a ticket, reading or party id outside them → `404`.

### Standard — adds

- Quality: `QualityTests(TicketId, MoistureBp, ImpurityBp, SampledBy, TestedAt)`; `DeductionRules(Commodity, MoistureBaseBp, MoistureFactorBp, ImpurityBaseBp, EffectiveFrom, ContractRef)`; deduction = net × (moisture excess × factor ÷ 10,000 + impurity excess) ÷ 10,000, computed in integers and rounded half-up to the kilogram once; payable = net − deduction.
- Price: `CommodityPrices(Commodity, Grade, Unit: Tonne | Ardeb, PriceMinor, EffectiveFrom, Source)`, `UnitFactors(Commodity, KgPerArdeb, EffectiveFrom)` (often quoted as 150 kg for wheat and 140 kg for maize: confirm with the buyer or the official announcement for the season); amount = payable kg × price ÷ kg per unit, integer piasters, half-up once.
- Void: `Completed → Voided` needs a reason and a second person's approval; a correction is a new ticket with `ReplacesTicketId`, keeping the original readings where they are still valid. A `Settled` ticket → `409 TICKET_SETTLED` until the settlement is reversed.
- Settlement: completed tickets of a party are settled into a payable (`domains/accounting/accounts-payable.md`) by stamping `SettlementId` with `UPDATE … WHERE "SettlementId" IS NULL AND "Status" = 'Completed'`; deductions for input credit come from `domains/agriculture/farmer-input-credit.md`.
- Open tickets older than the owner's limit (default 24 hours) are listed and escalated; an open ticket blocks a new first weighing of the same plate.

### Advanced — adds

- Tare history per plate: a tare more than the tolerance (default 300 kg) away from the plate's median tare is flagged for review before settlement.
- Plate-reading cameras attach an image to each reading; the reading stores the camera's plate and confidence.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Indicator still swinging when the operator presses "weigh" | Reading `Stable = false` → `409 READING_NOT_USABLE`; the operator waits |
| Operator types 32,400 kg because the cable is loose | Manual reading saved pending approval; ticket cannot complete until a supervisor approves with a reason |
| Purchase: second weighing (empty) heavier than the first | `409 INVALID_WEIGHT`; nothing completed |
| Same reading id used for two trucks | `ReadingUses` primary key → `409 READING_NOT_USABLE` on the second |
| Second weighing for plate "ق ط 1234" on a ticket opened for "ق ط 1243" | `409 VEHICLE_MISMATCH` |
| Net 30,000 kg wheat, moisture 14.5% with base 13.5% and factor 1:1, impurity within base | 1.00% deducted: payable 29,700 kg |
| 29,700 kg at 2,000.00 EGP per ardeb, the season's factor row saying 150 kg | 198 ardeb = 396,000.00 EGP (39,600,000 piasters) |
| Voiding a ticket already in a settlement paid yesterday | `409 TICKET_SETTLED`; settlement reversal first |
| User of site A opens a ticket of site B or another tenant | `404` |
| Data at 100×: harvest season, 3,000 trucks a day per site, 40 sites, 10M tickets | Readings partitioned by month on `ReadAt` (primary key `(Id, ReadAt)`, since a partitioned table's unique key must hold the partition column); open tickets on partial index `(TenantId, ScaleId) WHERE "Status" = 'Open'`; party statements keyset-paged on `(TenantId, PartyId, ServiceDay, Id)` |
| Twice / parallel: two operators complete the same ticket | Guarded `Open → Completed` with `Version`: one succeeds, the other `409 TICKET_STATE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function PayableKg(NetKg: bigint, Test: { MoistureBp: bigint; ImpurityBp: bigint }, Rule: { MoistureBaseBp: bigint; MoistureFactorBp: bigint; ImpurityBaseBp: bigint }) {
  const Moist = Test.MoistureBp > Rule.MoistureBaseBp ? (Test.MoistureBp - Rule.MoistureBaseBp) * Rule.MoistureFactorBp : 0n
  const Impure = Test.ImpurityBp > Rule.ImpurityBaseBp ? (Test.ImpurityBp - Rule.ImpurityBaseBp) * 10_000n : 0n
  return NetKg - (NetKg * (Moist + Impure) + 50_000_000n) / 100_000_000n
}

export const AmountMinor = (PayableKg: bigint, PriceMinor: bigint, KgPerUnit: bigint) => (PayableKg * PriceMinor * 2n + KgPerUnit) / (KgPerUnit * 2n)

export async function CompleteTicket(Ctx: TCtx, TicketId: string, SecondReadingId: string, Version: number) {
  return db.transaction(async (Tx) => {
    const [T] = await Tx.select().from(WeighTickets)
      .where(and(eq(WeighTickets.TenantId, Ctx.TenantId), eq(WeighTickets.Id, TicketId), inArray(WeighTickets.SiteId, Ctx.BranchIds))).for("update")
    if (!T) throw new AppError("TICKET_NOT_FOUND", 404)
    if (T.Status !== "Open" || T.Version !== Version) throw new AppError("TICKET_STATE", 409, { Status: T.Status })
    const [R] = await Tx.select().from(ScaleReadings).where(and(eq(ScaleReadings.TenantId, Ctx.TenantId), eq(ScaleReadings.Id, SecondReadingId), eq(ScaleReadings.ScaleId, T.ScaleId),
      eq(ScaleReadings.Stable, true), sql`${ScaleReadings.ReadAt} > now() - interval '60 seconds'`, or(eq(ScaleReadings.Source, "Indicator"), isNotNull(ScaleReadings.ApprovedBy))))
    if (!R) throw new AppError("READING_NOT_USABLE", 409)
    if (R.Plate !== T.VehiclePlate) throw new AppError("VEHICLE_MISMATCH", 409)
    const Used = await Tx.insert(ReadingUses).values({ TenantId: Ctx.TenantId, ReadingId: R.Id, TicketId }).onConflictDoNothing().returning({ ReadingId: ReadingUses.ReadingId })
    if (Used.length === 0) throw new AppError("READING_NOT_USABLE", 409)
    const Gross = T.FirstKg > R.WeightKg ? T.FirstKg : R.WeightKg
    const Tare = T.FirstKg > R.WeightKg ? R.WeightKg : T.FirstKg
    if (Gross === Tare || (T.Direction === "Purchase" && R.WeightKg >= T.FirstKg)) throw new AppError("INVALID_WEIGHT", 409)
    const [Done] = await Tx.update(WeighTickets)
      .set({ SecondReadingId, SecondKg: R.WeightKg, SecondAt: R.ReadAt, GrossKg: Gross, TareKg: Tare, NetKg: Gross - Tare, Status: "Completed", Version: sql`${WeighTickets.Version} + 1` })
      .where(and(eq(WeighTickets.TenantId, Ctx.TenantId), eq(WeighTickets.Id, TicketId), eq(WeighTickets.Status, "Open")))
      .returning()
    return Done
  })
}
```

`ReadingUses` holds every reading a weighing consumed (first and second), so one reading can never weigh two trucks. `R.Plate` is the plate the operator confirmed on the reading screen (or the camera's). `PayableKg(30_000n, { MoistureBp: 1_450n, ImpurityBp: 0n }, { MoistureBaseBp: 1_350n, MoistureFactorBp: 10_000n, ImpurityBaseBp: 200n })` is `29_700n`; `AmountMinor(29_700n, 200_000n, 150n)` is `39_600_000n`.

Other stacks: the scale agent is a small service on the site PC reading the indicator over serial or TCP and posting readings; the server never trusts a weight typed into the request.

## Verify

- [ ] `[M]` A ticket cannot complete from a typed weight without an approved manual reading.
- [ ] `[M]` Weight columns of a completed ticket cannot be updated by the app role.
- [ ] `[S]` Deduction and price math match the worked examples above to the kilogram and piaster.
- [ ] `[S]` Voiding a settled ticket is refused; a correction ticket references the voided one.
- [ ] `[A]` A tare 500 kg off the plate's median is flagged before settlement.

## Pitfalls

- **Weights typed by the operator** → collusion on weights is invisible → readings from the indicator, manual entry approved by someone else.
- **Editing a completed ticket** → statements and payments disagree with the printed ticket → void plus replacement ticket.
- **Kilograms as floats or tonnes with decimals** → rounding drift across thousands of trucks → integer kilograms, one rounding at payment.

## Related

`domains/agriculture/farmer-input-credit.md` · `domains/agriculture/crop-cycles.md` · `integrations/scales-barcode-scanners.md` · `backend/data/ids-and-numbers.md` · `domains/accounting/accounts-payable.md` · `backend/data/money.md`
