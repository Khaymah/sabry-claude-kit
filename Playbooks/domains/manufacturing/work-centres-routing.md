# Work centres and routings

- **Situation:** defining machines, lines and stations ("مكنة", "خط انتاج", "مركز عمل"), the steps a product goes through ("مراحل التصنيع", "خط سير"), setup time vs run time, hourly machine and labour rates, efficiency, alternate machines, a step done by an outside workshop, "the routing changed but old orders still use the old steps".
- **Skip when:** products are assembled in one step with no machine time worth planning or costing (`domains/inventory/assembly-bom.md`); labour is costed as a flat overhead per unit.
- **Decision:** a work centre is a capacity and cost unit in one plant (branch) with a machine count, efficiency and utilisation in basis points, a shift calendar and effective-dated hourly rates; a routing is a versioned list of operations per product and plant, each with a work centre, setup minutes per order, run seconds per a stated base quantity, and queue/move minutes; release snapshots the operations with their computed standard seconds onto the order. Rates, codes and default times the owner or the cost accountant states win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A handful of machines, one routing per product, times used for costing only |
| Standard | Several lines, versioned routings, rates by date, times feeding scheduling and shop-floor reporting |
| Advanced | Alternate work centres, overlapping operations, subcontracted steps, several plants |

## Rules

### Minimum — always, never cut

- `WorkCentres(Id, TenantId, BranchId, Code, Machines, EfficiencyBps, UtilisationBps, CalendarId, IsActive)`; code unique per `(TenantId, BranchId, Code)`; `Machines` 1–1,000, both basis-point fields 1–15,000 (efficiency above 100% is real for a fast crew).
- `RoutingOperations(RoutingId, Seq, WorkCentreId, SetupMinutes, RunSeconds, PerQuantity, QueueMinutes, MoveMinutes)`; times are integers, run time per `PerQuantity` units (0.4 s per piece is `RunSeconds = 40, PerQuantity = 100`), never a float.
- Seq numbers leave gaps (10, 20, 30) and are unique per routing, so an inserted step does not renumber history.
- Setup is per order (per batch), run is per unit: standard seconds = `SetupMinutes × 60 + ceil(RunSeconds × Qty ÷ PerQuantity)`, computed in integers.
- A routing operation's work centre must be active and in the routing's plant; otherwise `409 WORK_CENTRE_INVALID`. All ids load through the tenant filter; a foreign id → `404`.
- Inputs bounded at the edge: at most 200 operations, setup 0–10,000 min, run 0–86,400 s, `PerQuantity` 1–1,000,000, code 1–32 chars → else `400 VALIDATION_FAILED` with `Details` per operation.

### Standard — adds

- `Routings(Id, TenantId, ProductVariantId, BranchId, Version, Status)` with one `Active` version per product and plant (partial unique index on `(TenantId, ProductVariantId, BranchId) WHERE "Status" = 'Active'`; its violation → `409 ROUTING_ALREADY_ACTIVE`); editing creates a new version, like BOMs.
- Release copies operations into `ProductionOrderOperations` with `StdSetupSeconds`, `StdRunSeconds` for the order quantity, `Status = 'Pending'`, and good/scrap counters; later routing edits never change an open order.
- BOM lines name the operation that consumes them (`OperationSeq`), so material is staged and backflushed at the right step (`domains/manufacturing/production-orders.md`).
- Rates are effective-dated rows `WorkCentreRates(WorkCentreId, ValidFrom, ValidTo, LabourPerHourMinor, MachinePerHourMinor, OverheadPerHourMinor)` with an exclusion constraint (`backend/data/effective-dating.md`); planned cost uses the rate valid at release, actual cost the rate valid on the confirmation's local date.
- Capacity load of an operation = standard seconds ÷ efficiency (`× 10,000 ÷ EfficiencyBps`, rounded up); available time = shift minutes × machines × utilisation (`domains/manufacturing/production-scheduling-capacity.md`).
- Deactivating a work centre with `Pending` or `Running` operations → `409 WORK_CENTRE_IN_USE` listing the orders; it stays usable by them.
- An operation flagged `IsReportingPoint` requires a confirmation; non-reporting steps are auto-confirmed with the next reporting point's quantities.

### Advanced — adds

- Alternate work centres per operation with their own times; the planner picks one per order operation, and costing uses the chosen one's rate.
- Overlap: `SendAheadQuantity` lets the next operation start once that many units passed, cutting lead time; scheduling respects it.
- Subcontracted operations carry a supplier and a price per unit instead of a work centre rate (`domains/manufacturing/subcontract-manufacturing.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Run time 0.4 s per piece, order of 25,001 pieces | `RunSeconds = 40, PerQuantity = 100`: `ceil(40 × 25,001 ÷ 100)` = 10,001 s; no float |
| Setup 45 min, order split into two orders of 500 | Each order carries its own 45 min setup; splitting doubles setup, shown to the planner |
| Efficiency 8,000 bps (80%) on 10,000 standard seconds | Capacity load 12,500 s |
| Routing edited while an order is `Released` | Order keeps its copied operations and times; the next release uses the new version |
| Machine hour rate raised on 1 July, order confirmed on 30 June and 2 July | Each confirmation costed at the rate valid on its Cairo date |
| Routing operation pointing at a work centre of another plant, or inactive | `409 WORK_CENTRE_INVALID`; routing not saved |
| Work centre id of another tenant in a routing save | `404`; nothing saved |
| Routing with 5,000 operations, `PerQuantity` 0, or negative setup | `400 VALIDATION_FAILED` with `Details` per operation |
| Data at 100× (2,000 work centres, routings of 150 operations, 300 releases/hour) | Release copies operations with one `INSERT … SELECT` joined to rates on `(TenantId, WorkCentreId, ValidFrom)`; no per-operation round trip |
| Twice / parallel: two engineers activate different routing versions of one product | Partial unique index lets one become `Active`; the other gets `409 ROUTING_ALREADY_ACTIVE` |
| Twice / parallel: release retried after a timeout | Order is already `Released` (guarded transition); operations are copied once because the copy runs in the same transaction as the transition |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SnapshotOperations(Tx: TTx, TenantId: string, OrderId: string, RoutingId: string, Quantity: number, AsOf: string) {
  if (!Number.isSafeInteger(Quantity) || Quantity < 1 || Quantity > 10_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  const Rows = await Tx.execute(sql`
    INSERT INTO "ProductionOrderOperations"
      ("TenantId", "ProductionOrderId", "Seq", "WorkCentreId", "StdSetupSeconds", "StdRunSeconds", "PlannedRateMinorPerHour", "Status")
    SELECT O."TenantId", ${OrderId}, O."Seq", O."WorkCentreId",
      O."SetupMinutes" * 60,
      (O."RunSeconds"::bigint * ${Quantity} + O."PerQuantity" - 1) / O."PerQuantity",
      R."LabourPerHourMinor" + R."MachinePerHourMinor" + R."OverheadPerHourMinor",
      'Pending'
    FROM "RoutingOperations" O
    JOIN "Routings" RT ON RT."Id" = O."RoutingId" AND RT."TenantId" = O."TenantId" AND RT."Status" = 'Active'
    JOIN "WorkCentres" W ON W."Id" = O."WorkCentreId" AND W."TenantId" = O."TenantId" AND W."IsActive"
    LEFT JOIN "WorkCentreRates" R ON R."TenantId" = O."TenantId" AND R."WorkCentreId" = O."WorkCentreId"
      AND R."ValidFrom" <= ${AsOf}::date AND (R."ValidTo" IS NULL OR R."ValidTo" > ${AsOf}::date)
    WHERE O."TenantId" = ${TenantId} AND O."RoutingId" = ${RoutingId}
    RETURNING "Seq", "PlannedRateMinorPerHour"`)
  if (Rows.length === 0) throw new AppError("ROUTING_NOT_ACTIVE", 409)
  const [Count] = await Tx.execute(sql`SELECT count(*)::int AS "N" FROM "RoutingOperations" WHERE "TenantId" = ${TenantId} AND "RoutingId" = ${RoutingId}`)
  if (Number(Count.N) !== Rows.length) throw new AppError("WORK_CENTRE_INVALID", 409)
  if (Rows.some((R) => R.PlannedRateMinorPerHour === null)) throw new AppError("WORK_CENTRE_RATE_MISSING", 409)
  return Rows.length
}

export const LoadSeconds = (StdSeconds: bigint, EfficiencyBps: number) => (StdSeconds * 10_000n + BigInt(EfficiencyBps) - 1n) / BigInt(EfficiencyBps)
```

The copy is one statement inside the release transaction, so a failed release leaves no orphan operations. An operation whose work centre became inactive drops out of the join; the count check then rejects the release with `409 WORK_CENTRE_INVALID`, and the thrown error rolls back the rows already copied. `AsOf` is the release's local date from `DayBounds` (`backend/data/time-zones.md`). Run seconds are cast to `bigint` before multiplying, so 86,400 s × 10 million units cannot overflow.

Other stacks: ERPs call these "resources" or "work centres" and "operations"; the per-base-quantity run time and the release snapshot are the parts to keep.

## Verify

- [ ] `[M]` Standard seconds for 0.4 s × 25,001 units equal 10,001 with no floating point in the path.
- [ ] `[M]` A routing operation on another tenant's work centre is rejected with `404`.
- [ ] `[S]` Editing the active routing leaves every released order's operations unchanged.
- [ ] `[S]` A confirmation on either side of a rate change is costed at the rate valid on its local date.
- [ ] `[A]` Choosing an alternate work centre changes the order operation's times and rate, not the routing.

## Pitfalls

- **Run time stored as minutes per unit in `real`** → 0.1 min rounding over 50,000 units is hours of error → integer seconds per base quantity.
- **Setup multiplied by quantity** → long runs look absurdly expensive → setup once per order.
- **One global hourly rate** → machine-heavy and labour-heavy products costed the same → rates per work centre by date.
- **Live routing read by open orders** → shop-floor screens change steps mid-run → snapshot at release.

## Related

`domains/manufacturing/production-orders.md` · `domains/manufacturing/production-scheduling-capacity.md` · `domains/manufacturing/shop-floor-tracking.md` · `domains/manufacturing/production-costing.md` · `backend/data/effective-dating.md` · `backend/data/working-days-holidays-calendar.md`
