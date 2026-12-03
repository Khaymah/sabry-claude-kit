# Plant maintenance (CMMS)

- **Situation:** preventive maintenance of machines ("صيانة وقائية") every month or every 500 running hours, breakdowns ("المكنة عطلت"), maintenance work orders and technicians, spare parts taken from the store, hour meters and cycle counters, downtime that must reduce production capacity, MTBF/MTTR, "the PM was generated three times", "the technician closed it without saying what broke".
- **Skip when:** maintenance is fully outsourced on a contract and nobody tracks machines, parts or downtime; equipment hired out to customers (`domains/booking/rentals-equipment-vehicles.md`); construction plant on hire with hour logs (`domains/construction/equipment-hours.md`); tenants' repair requests in a building (`domains/real-estate/maintenance-requests.md`).
- **Decision:** each machine is a maintainable asset (linked to its work centre and, when the accountant wants, to the fixed-asset register) with meters whose readings only rise; preventive plans are calendar- or meter-based and create at most one open work order per plan (a partial unique index, not a check in code), with the next due point counted from the last completion; breakdowns open one corrective work order per asset and a downtime record that removes capacity until the order is completed; spare parts leave stock only through stock-ledger movements referencing the work order. Intervals, priorities, failure codes and safety steps come from the owner's maintenance manager.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Asset list, breakdown work orders, monthly PM by calendar |
| Standard | Meter-based PM, spare parts from stock, downtime feeding capacity, failure codes, cost per asset |
| Advanced | Condition monitoring feeds, PM checklists with sign-off and lockout/tagout, MTBF/MTTR and Pareto by failure, capitalised overhauls |

## Rules

### Minimum — always, never cut

- Work orders: `Kind` `Corrective | Preventive | Inspection`, statuses `Open → InProgress → (WaitingParts) → Completed`, plus `Cancelled`, by guarded transitions (`backend/workflows/state-machines.md`).
- One open preventive order per plan: unique `(TenantId, PlanId) WHERE "Status" IN ('Open', 'InProgress', 'WaitingParts')`; one open breakdown order per asset the same way. The generator inserts with `ON CONFLICT DO NOTHING`; a PM still open when the next due date comes is shown overdue, never stacked.
- Assets, plans and work orders load through the tenant filter and the user's allowed plants; a foreign id → `404`.
- Completing a corrective order needs the failure code (problem, cause, remedy from the tenant's lists) and the time the machine ran again → else `400 VALIDATION_FAILED` with `Details`.

### Standard — adds

- Meter readings are integers (run hours in tenths, cycles as counts) and never decrease: the asset row is locked, a reading below the last → `409 METER_DECREASED`; a meter replacement is its own event that sets a new baseline.
- A reading rising faster than physically possible (more than the elapsed hours, plus 1 hour slack, for a run-hour meter) → `409 METER_IMPLAUSIBLE`; the supervisor can confirm it with a reason.
- Meter-based plans are evaluated when a reading is recorded, in its transaction; calendar plans by a daily job after the Cairo day starts (`backend/reliability/background-jobs.md`).
- Next due is floating by default: completion meter + interval, or completion date + interval (end-of-month clamped); a plan the owner marks `Fixed` keeps the original grid (every 1st of the month) instead.
- A reading that jumps past several due points (250 → 760 with a 250-hour plan) creates one order, not three.
- Spare parts: planned orders reserve parts (`domains/inventory/reservations.md`); issue is `IssueAtAverage` with `Reason = 'Consumption'`, `ReferenceType = 'MaintenanceOrderLine'`; a short part → `409 OUT_OF_STOCK` and the order goes `WaitingParts`. Unused parts come back by a return movement.
- Cost per order = parts (movement costs) + labour minutes × technician rate + external service bills, posted to the maintenance expense account and the asset's cost centre (`domains/accounting/cost-centres.md`); an overhaul is capitalised only when the accountant marks it (`domains/accounting/fixed-assets.md`).
- A breakdown order writes a downtime row `(WorkCentreId, StartedAt, EndedAt NULL)` in its transaction; completion closes it; scheduled operations in that window are flagged `NeedsReschedule` (`domains/manufacturing/production-scheduling-capacity.md`). Planned PM downtime is entered ahead and removes capacity the same way.

### Advanced — adds

- Checklists per plan with a result per step; safety steps (lockout/tagout) must be signed before the order can go `InProgress`.
- MTBF and MTTR per asset from corrective orders and downtime, in a nightly rollup.
- Condition readings (vibration, temperature) from devices arrive through `ProcessedWebhooks`-style dedupe and open an inspection order when over a limit.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Reading 1,240.0 h after 1,250.5 h | `409 METER_DECREASED`; nothing stored |
| Reading +300 h one day after the last reading | `409 METER_IMPLAUSIBLE`; supervisor may confirm with a reason |
| 250-hour plan, last PM at 250, reading jumps to 760 | One PM order due at 500; after completion at 760, next due 1,010 |
| PM for March still open when April's is due | No second order; March's shown overdue |
| Monthly PM completed on 31 January | Next due 28 February (29 in a leap year), then counted from that completion |
| Breakdown reported twice by two operators | One open corrective order; the second report returns it and adds a note |
| Spare bearing out of stock | `409 OUT_OF_STOCK`; order `WaitingParts`; downtime keeps running |
| Corrective order closed without a failure code | `400 VALIDATION_FAILED` with `Details` on `FailureCode` |
| Technician completes a work order id of another tenant | `404`; nothing changes |
| Data at 100× (20,000 assets, 80,000 plans, 1 million readings a month) | Readings evaluate only that asset's meter plans on `(TenantId, AssetId, Trigger)`; the calendar job reads `(TenantId, NextDueDate) WHERE "IsActive"` in batches of 500; readings partitioned by month at Advanced |
| Twice / parallel: daily job and a reading both try to create the same PM order | Partial unique index lets one insert; the other does nothing |
| Twice / parallel: two readings for one asset at once | Asset row lock orders them; the lower one arriving second gets `409 METER_DECREASED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordMeterReading(Ctx: TCtx & { Zone: string }, AssetId: string, In: { ReadingTenths: number; ReadAt: Date }) {
  if (!Number.isSafeInteger(In.ReadingTenths) || In.ReadingTenths < 0 || In.ReadingTenths > 10_000_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ReadingTenths", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Asset] = await Tx.select().from(MaintenanceAssets)
      .where(and(eq(MaintenanceAssets.TenantId, Ctx.TenantId), eq(MaintenanceAssets.Id, AssetId), inArray(MaintenanceAssets.BranchId, Ctx.BranchIds)))
      .for("update")
    if (!Asset) throw new AppError("ASSET_NOT_FOUND", 404)
    if (In.ReadingTenths < Asset.LastMeterTenths) throw new AppError("METER_DECREASED", 409, { Last: Asset.LastMeterTenths })
    const ElapsedTenths = Asset.LastMeterAt ? Math.ceil((In.ReadAt.getTime() - Asset.LastMeterAt.getTime()) / 360_000) : Infinity
    if (In.ReadingTenths - Asset.LastMeterTenths > ElapsedTenths + 10) throw new AppError("METER_IMPLAUSIBLE", 409)
    await Tx.insert(MeterReadings).values({ TenantId: Ctx.TenantId, AssetId, ReadingTenths: In.ReadingTenths, ReadAt: In.ReadAt, CreatedBy: Ctx.UserId })
    await Tx.update(MaintenanceAssets).set({ LastMeterTenths: In.ReadingTenths, LastMeterAt: In.ReadAt })
      .where(and(eq(MaintenanceAssets.TenantId, Ctx.TenantId), eq(MaintenanceAssets.Id, AssetId)))
    const Due = await Tx.select({ Id: MaintenancePlans.Id, NextDueTenths: MaintenancePlans.NextDueTenths }).from(MaintenancePlans)
      .where(and(eq(MaintenancePlans.TenantId, Ctx.TenantId), eq(MaintenancePlans.AssetId, AssetId), eq(MaintenancePlans.Trigger, "Meter"),
        eq(MaintenancePlans.IsActive, true), lte(MaintenancePlans.NextDueTenths, In.ReadingTenths)))
    const Created: string[] = []
    for (const P of Due) {
      const [Row] = await Tx.insert(MaintenanceWorkOrders).values({ TenantId: Ctx.TenantId, AssetId, PlanId: P.Id, Kind: "Preventive", Status: "Open", DueTenths: P.NextDueTenths, CreatedBy: Ctx.UserId })
        .onConflictDoNothing({ target: [MaintenanceWorkOrders.TenantId, MaintenanceWorkOrders.PlanId], where: sql`"Status" IN ('Open', 'InProgress', 'WaitingParts')` })
        .returning({ Id: MaintenanceWorkOrders.Id })
      if (!Row) continue
      const Year = Number(new Intl.DateTimeFormat("en-CA", { timeZone: Ctx.Zone, year: "numeric" }).format(In.ReadAt))
      const WoNumber = await NextNumber(Tx, Ctx.TenantId, "MaintenanceOrder", Year)
      await Tx.update(MaintenanceWorkOrders).set({ Number: WoNumber }).where(and(eq(MaintenanceWorkOrders.TenantId, Ctx.TenantId), eq(MaintenanceWorkOrders.Id, Row.Id)))
      Created.push(Row.Id)
    }
    return { Created }
  })
}
```

The asset row lock comes before the read of the last reading, so two readings cannot both pass the monotonic check. `ReadAt` is validated at the edge (not in the future beyond 5 minutes of server time, not before the last reading). The partial unique index makes "one open order per plan" hold for the daily job, this path and a manual create alike; the plan's `NextDueTenths` moves only when the order completes (floating schedule). The counter year is the tenant's local year (`Ctx.Zone`), so a reading at 00:30 Cairo on 1 January counts in the new year. Each asset has a handful of meter plans, so the loop is bounded.

Other stacks: commercial CMMS tools own this well; integrate by work order id and keep downtime and spare-part movements flowing into our capacity and stock.

## Verify

- [ ] `[M]` Running the PM generator twice for the same day creates one order per plan.
- [ ] `[S]` A decreasing meter reading is refused under parallel submission.
- [ ] `[S]` A breakdown order removes the work centre's capacity until completion and flags overlapping scheduled operations.
- [ ] `[S]` Parts issued to a work order appear as `Consumption` movements and in the order's cost.
- [ ] `[A]` A PM order with an unsigned lockout step cannot start.

## Pitfalls

- **"Has an open PM?" checked in code before insert** → the job and a reading create two → partial unique index.
- **Next due from the original grid after a late PM** → two PMs a week apart → floating from completion unless the plan is `Fixed`.
- **Parts taken "for maintenance" by a stock adjustment** → cost lands nowhere → issue against the work order.
- **Downtime as a free-text note** → capacity and OEE ignore breakdowns → a downtime row with times.

## Related

`domains/manufacturing/production-scheduling-capacity.md` · `domains/manufacturing/shop-floor-tracking.md` · `domains/manufacturing/work-centres-routing.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/reservations.md` · `domains/accounting/fixed-assets.md` · `domains/accounting/cost-centres.md` · `backend/workflows/state-machines.md`
