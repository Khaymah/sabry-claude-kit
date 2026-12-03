# Shop-floor tracking

- **Situation:** operators reporting on tablets at the machine ("تقفيل مرحلة", "تسجيل انتاج الوردية"), start/stop of an operation, good and scrap counts per step, labour and machine time, downtime with a reason, a tablet that was offline all shift, night shifts across midnight, live production boards, OEE, "the count at step 3 is higher than step 2".
- **Skip when:** output is only recorded once per order at the end (`domains/manufacturing/production-orders.md` receipts are enough), or a PLC/MES owns floor data and sends us totals per order.
- **Decision:** every report from the floor is an immutable `OperationConfirmations` row (good, scrap with a reason code, setup and run minutes, employee, work centre, start/end, shift date) deduplicated by a client-generated `ClientEventId`, applied in one transaction that locks the order row and raises the operation's counters by a guarded relative update, so a step can never report more units than the previous reporting step passed; corrections are reversing confirmations, never edits. Reason codes, tolerances and shift rules the owner states win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Quantities per operation entered at the end of a shift |
| Standard | Tablets per work centre, start/stop times, labour cost from confirmations, offline queue, live board |
| Advanced | Machine counters or PLC feeds, OEE, multi-machine operators, crew reporting |

## Rules

### Minimum — always, never cut

- Confirmation: `GoodQuantity`, `ScrapQuantity` integers 0–1,000,000, not both 0; scrap needs a `ScrapReasonCode` from the tenant's list; minutes 0–1,440 → else `400 VALIDATION_FAILED` with `Details`.
- Quantity flow: an operation's `GoodQuantity + ScrapQuantity` never exceeds the previous reporting operation's `GoodQuantity` (the first operation: planned plus tolerance); a breach → `409 QUANTITY_EXCEEDS_PREVIOUS` with the available count.
- The order row is locked (`SELECT … FOR UPDATE`) before reading the two operations, so a confirmation and a reversal on neighbouring steps cannot both pass on stale counts (`backend/data/concurrency.md`).
- Confirmations are never updated or deleted; a mistake is a confirmation with `ReversesId` and negated quantities, under the same guard in the other direction (step n cannot drop below what step n+1 already took).
- The operation, order and work centre load through the tenant filter and the user's allowed branches; a scanned barcode of another tenant's order → `404`. The employee id comes from the logged-in session or a badge scan validated server-side, never a free field.

### Standard — adds

- `ClientEventId` (UUID made on the tablet) is unique per tenant; a resent event returns the stored result (`backend/reliability/idempotency.md`, `mobile/offline-sync.md`).
- Offline batches are sorted by order, operation `Seq` and device time before applying, so step 20's events never arrive before step 10's in one batch; an event that still fails stays in the tablet's queue with the error shown, never dropped.
- Device times are data: stored as sent, rejected when `EndedAt` is more than 5 minutes after the server's clock, before `StartedAt`, longer than 24 h, or older than the owner's back-entry window (default 7 days) (`backend/reliability/clock-skew.md`).
- `ShiftDate` is the local date on which the shift started (from the work centre's calendar in the tenant's zone), not the calendar date of the event: a night shift 22:00–06:00 reports on its start date.
- Labour and machine cost of a confirmation = minutes × the work centre rate valid on `ShiftDate`, written to the order's cost entries in the same transaction (`domains/manufacturing/production-costing.md`).
- Downtime is its own record `(WorkCentreId, StartedAt, EndedAt, ReasonCode)`; unplanned downtime above the owner's threshold opens a maintenance request (`domains/manufacturing/maintenance-cmms.md`).
- Live boards subscribe to `{ Type: "OperationConfirmed", EntityId, Version }` events (`backend/api/realtime-sse.md`); the board reads counters, never sums confirmations per request.
- A confirmation of the last reporting operation creates the production receipt in the same transaction when the tenant enables `ReceiptOnLastOperation`.

### Advanced — adds

- OEE per work centre and shift = availability (run time ÷ planned time) × performance (standard time of good + scrap ÷ run time) × quality (good ÷ good + scrap), from a nightly rollup, not per request.
- Machine counters arrive as cumulative readings; the delta between two readings is the quantity, a counter reset (reading lower than the last) is a new baseline, never a negative count.
- Multi-machine operators: labour minutes are split across the overlapping confirmations; overlapping time for one employee is flagged, not blocked.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Step 20 reports 510 good when step 10 passed 500 | `409 QUANTITY_EXCEEDS_PREVIOUS` with available 500; nothing written |
| Step 10 reversal of 100 after step 20 already took 450 of 500 | `409 QUANTITY_EXCEEDS_PREVIOUS`; at most 50 can be reversed |
| Scrap of 12 with no reason code | `400 VALIDATION_FAILED` with `Details` on `ScrapReasonCode` |
| Night shift 22:00–06:00 Cairo, event at 02:30 on 15 March | `ShiftDate` 14 March; rates and shift reports use 14 March |
| Night shift on the DST change night | Shift length is 7 or 9 real hours; minutes come from `EndedAt − StartedAt` in UTC, never from wall-clock subtraction |
| Tablet offline for 3 hours sends 60 events, two of them twice | Batch sorted by `Seq` and device time; duplicates return the first result; each event its own short transaction |
| Device clock set to next year | `400 VALIDATION_FAILED` on `EndedAt`; event kept on the tablet for the operator to fix |
| Barcode of another tenant's production order scanned | `404`; no hint the order exists |
| Data at 100× (300 tablets, peaks of 20 events/s, 40 million confirmations a year) | Each event touches one order row and two operation rows by primary key; confirmations indexed `(TenantId, ProductionOrderOperationId)` and `(TenantId, WorkCentreId, ShiftDate)`; partitioned by month at Advanced; boards read counters |
| Twice / parallel: two operators confirm the last 50 units of step 20 at once | Order row lock serialises them; the second sees 0 available and gets `409 QUANTITY_EXCEEDS_PREVIOUS` |
| Twice / parallel: the same `ClientEventId` sent from two retries at once, or again after the order completed | Unique index on `(TenantId, ClientEventId)` lets one insert win; the other returns `Replayed` with the first confirmation's id and no counter change |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TConfirm = { ClientEventId: string; EmployeeId: string; Good: number; Scrap: number; ScrapReasonCode?: string; SetupMinutes: number; RunMinutes: number; StartedAt: Date; EndedAt: Date; ShiftDate: string }

export async function ConfirmOperation(Ctx: TCtx, OperationId: string, In: TConfirm) {
  return db.transaction(async (Tx) => {
    const [Op] = await Tx.select({ OrderId: ProductionOrderOperations.ProductionOrderId, Seq: ProductionOrderOperations.Seq, WorkCentreId: ProductionOrderOperations.WorkCentreId })
      .from(ProductionOrderOperations).where(and(eq(ProductionOrderOperations.TenantId, Ctx.TenantId), eq(ProductionOrderOperations.Id, OperationId)))
    const [Order] = Op ? await Tx.select({ Planned: ProductionOrders.PlannedQuantity, Tolerance: ProductionOrders.OverTolerance, Status: ProductionOrders.Status })
      .from(ProductionOrders).where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, Op.OrderId), inArray(ProductionOrders.BranchId, Ctx.BranchIds)))
      .for("update") : []
    if (!Op || !Order) throw new AppError("OPERATION_NOT_FOUND", 404)
    const [Claim] = await Tx.insert(OperationConfirmations).values({
      TenantId: Ctx.TenantId, ProductionOrderOperationId: OperationId, EmployeeId: In.EmployeeId, WorkCentreId: Op.WorkCentreId,
      GoodQuantity: In.Good, ScrapQuantity: In.Scrap, ScrapReasonCode: In.ScrapReasonCode, SetupMinutes: In.SetupMinutes, RunMinutes: In.RunMinutes,
      StartedAt: In.StartedAt, EndedAt: In.EndedAt, ShiftDate: In.ShiftDate, ClientEventId: In.ClientEventId,
    }).onConflictDoNothing().returning({ Id: OperationConfirmations.Id })
    if (!Claim) {
      const [Prior] = await Tx.select({ Id: OperationConfirmations.Id, OperationId: OperationConfirmations.ProductionOrderOperationId }).from(OperationConfirmations)
        .where(and(eq(OperationConfirmations.TenantId, Ctx.TenantId), eq(OperationConfirmations.ClientEventId, In.ClientEventId)))
      if (Prior.OperationId !== OperationId) throw new AppError("IDEMPOTENCY_KEY_REUSED", 422)
      return { Replayed: true, ConfirmationId: Prior.Id }
    }
    if (Order.Status !== "Released" && Order.Status !== "InProgress") throw new AppError("ORDER_NOT_RELEASED", 409)
    const [Prev] = await Tx.select({ Good: ProductionOrderOperations.GoodQuantity }).from(ProductionOrderOperations)
      .where(and(eq(ProductionOrderOperations.TenantId, Ctx.TenantId), eq(ProductionOrderOperations.ProductionOrderId, Op.OrderId),
        lt(ProductionOrderOperations.Seq, Op.Seq), eq(ProductionOrderOperations.IsReportingPoint, true)))
      .orderBy(desc(ProductionOrderOperations.Seq)).limit(1)
    const Available = Prev ? Prev.Good : Order.Planned + Order.Tolerance
    const [Updated] = await Tx.update(ProductionOrderOperations).set({
      GoodQuantity: sql`${ProductionOrderOperations.GoodQuantity} + ${In.Good}`,
      ScrapQuantity: sql`${ProductionOrderOperations.ScrapQuantity} + ${In.Scrap}`,
      Status: "Running", Version: sql`${ProductionOrderOperations.Version} + 1`,
    }).where(and(eq(ProductionOrderOperations.TenantId, Ctx.TenantId), eq(ProductionOrderOperations.Id, OperationId),
      sql`${ProductionOrderOperations.GoodQuantity} + ${ProductionOrderOperations.ScrapQuantity} + ${In.Good + In.Scrap} <= ${Available}`))
      .returning({ Version: ProductionOrderOperations.Version })
    if (!Updated) throw new AppError("QUANTITY_EXCEEDS_PREVIOUS", 409, { Available })
    await Tx.update(ProductionOrders).set({ Status: "InProgress" })
      .where(and(eq(ProductionOrders.TenantId, Ctx.TenantId), eq(ProductionOrders.Id, Op.OrderId), eq(ProductionOrders.Status, "Released")))
    return { Replayed: false, ConfirmationId: Claim.Id, Version: Updated.Version }
  })
}
```

Input bounds, the scrap reason and the device-time checks run at the edge before this call; `ShiftDate` is computed server-side from the work centre's calendar. The order row lock comes before the reads that decide the write, and all neighbouring-step changes take the same lock, so the guard sees committed counts. A resent event is answered from the stored claim before the status check, so a tablet syncing after the order completed still gets its replay. A thrown `409` rolls back the claim, so the tablet can retry the same `ClientEventId` after fixing it. Cost entries and the SSE event are written in the same transaction (omitted).

Other stacks: MES products expose the same "confirmation" object; integrate per confirmation id, never per order total.

## Verify

- [ ] `[M]` Step 2 cannot report more than step 1 passed, even when two tablets confirm in parallel.
- [ ] `[M]` A reversal on step 1 below what step 2 consumed is refused.
- [ ] `[S]` Replaying an offline batch twice leaves counters unchanged the second time.
- [ ] `[S]` An event at 02:30 of a night shift lands on the previous `ShiftDate`.
- [ ] `[A]` A machine counter reset produces no negative quantity.

## Pitfalls

- **Editing a confirmation's quantity** → labour cost and counters no longer match history → reversal plus new confirmation.
- **Using the server's receive time as the event time** → offline shifts all land at sync time → device time as data, checked against limits.
- **Shift reports by calendar date** → the night shift is split across two days → `ShiftDate` from shift start.
- **Lock order differs between confirm and reverse** → deadlocks under load → always lock the order row first.

## Related

`domains/manufacturing/production-orders.md` · `domains/manufacturing/work-centres-routing.md` · `domains/manufacturing/scrap-rework-byproducts.md` · `mobile/offline-sync.md` · `mobile/kiosk-tablets.md` · `backend/reliability/clock-skew.md` · `backend/api/realtime-sse.md`
